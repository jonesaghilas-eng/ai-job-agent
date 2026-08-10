import type { Prisma, User } from '@prisma/client';
import { prisma } from '@/lib/db';
import { recordEvent, JobEventType } from '@/lib/events';
import { WaitpointKind } from '@/lib/waitpoint';
import { parsePreferences } from '@/lib/preferences';
import { applyTiered, type TierResult } from './tiered';

export const ApplyRunStatus = {
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  PAUSED: 'PAUSED',
  FAILED: 'FAILED',
} as const;

export const ApplyTaskStatus = {
  QUEUED: 'QUEUED',
  PREPARING: 'PREPARING',
  BROWSER_RUNNING: 'BROWSER_RUNNING',
  READY_FOR_COMMIT: 'READY_FOR_COMMIT',
  RETRY_SCHEDULED: 'RETRY_SCHEDULED',
  BLOCKED_HUMAN: 'BLOCKED_HUMAN',
  SUBMIT_UNVERIFIED: 'SUBMIT_UNVERIFIED',
  POSSIBLY_COMMITTED: 'POSSIBLY_COMMITTED',
  UNKNOWN_EXTERNAL_STATE: 'UNKNOWN_EXTERNAL_STATE',
  SUBMITTED_VERIFIED: 'SUBMITTED_VERIFIED',
  FAILED: 'FAILED',
  SKIPPED: 'SKIPPED',
} as const;

export type ApplyTaskStatus = (typeof ApplyTaskStatus)[keyof typeof ApplyTaskStatus];

/** States that are safe to put back in the browser queue after new input. */
export const REQUEUE_AFTER_INPUT_STATUSES: ApplyTaskStatus[] = [
  ApplyTaskStatus.BLOCKED_HUMAN,
];

export function canRequeueAfterInput(status: string): boolean {
  return REQUEUE_AFTER_INPUT_STATUSES.includes(status as ApplyTaskStatus);
}

export const TERMINAL = new Set<string>([
  ApplyTaskStatus.SUBMITTED_VERIFIED,
  ApplyTaskStatus.SUBMIT_UNVERIFIED,
  ApplyTaskStatus.POSSIBLY_COMMITTED,
  ApplyTaskStatus.UNKNOWN_EXTERNAL_STATE,
  ApplyTaskStatus.BLOCKED_HUMAN,
  ApplyTaskStatus.FAILED,
  ApplyTaskStatus.SKIPPED,
]);

const ACTIVE_OR_UNCERTAIN_TASK_STATUSES = [
  ApplyTaskStatus.QUEUED,
  ApplyTaskStatus.PREPARING,
  ApplyTaskStatus.BROWSER_RUNNING,
  ApplyTaskStatus.READY_FOR_COMMIT,
  ApplyTaskStatus.RETRY_SCHEDULED,
  ApplyTaskStatus.BLOCKED_HUMAN,
  ApplyTaskStatus.SUBMIT_UNVERIFIED,
];

export function providerForApplyUrl(url: string | null | undefined): string {
  const u = (url ?? '').toLowerCase();
  if (/teamtailor/.test(u)) return 'Teamtailor';
  if (/linkedin/.test(u)) return 'LinkedIn';
  if (/arbetsformedlingen|platsbanken|jobtech/.test(u)) return 'Platsbanken';
  if (/workday|myworkdayjobs/.test(u)) return 'Workday';
  if (/greenhouse/.test(u)) return 'Greenhouse';
  if (/lever\.co|jobs\.lever/.test(u)) return 'Lever';
  if (/smartrecruiters/.test(u)) return 'SmartRecruiters';
  return 'Generic';
}

export async function refreshApplyRunCounts(applyRunId: string) {
  const tasks = await prisma.applyTask.findMany({
    where: { apply_run_id: applyRunId },
    select: { status: true },
  });
  const total = tasks.length;
  const submitted = tasks.filter((t) => t.status === ApplyTaskStatus.SUBMITTED_VERIFIED).length;
  const unverified = tasks.filter((t) =>
    t.status === ApplyTaskStatus.SUBMIT_UNVERIFIED || t.status === ApplyTaskStatus.POSSIBLY_COMMITTED,
  ).length;
  const blocked = tasks.filter((t) => t.status === ApplyTaskStatus.BLOCKED_HUMAN).length;
  const failed = tasks.filter((t) =>
    t.status === ApplyTaskStatus.FAILED || t.status === ApplyTaskStatus.UNKNOWN_EXTERNAL_STATE,
  ).length;
  const running = tasks.some((t) => !TERMINAL.has(t.status));
  const status =
    total === 0 ? ApplyRunStatus.COMPLETED :
    running ? ApplyRunStatus.RUNNING :
    blocked > 0 || unverified > 0 ? ApplyRunStatus.PAUSED :
    submitted > 0 ? ApplyRunStatus.COMPLETED :
    ApplyRunStatus.FAILED;

  return prisma.applyRun.update({
    where: { id: applyRunId },
    data: {
      status,
      total,
      submitted_count: submitted,
      unverified_count: unverified,
      blocked_count: blocked,
      failed_count: failed,
      ended_at: status === ApplyRunStatus.RUNNING ? null : new Date(),
    },
    include: { tasks: { orderBy: { created_at: 'asc' } } },
  });
}

/** Resume the durable parent assignment after new truthful state arrives. */
export async function resumeParentAutopilotRuns(applyRunIds: string[]): Promise<string[]> {
  const ids = [...new Set(applyRunIds.filter(Boolean))];
  if (!ids.length) return [];
  const runs = await prisma.applyRun.findMany({
    where: { id: { in: ids } },
    select: { id: true, autopilot_run_id: true },
  });
  await prisma.applyRun.updateMany({
    where: { id: { in: runs.map((run) => run.id) } },
    data: { status: ApplyRunStatus.RUNNING, ended_at: null },
  });
  const autopilotIds = [...new Set(runs.map((run) => run.autopilot_run_id).filter((id): id is string => Boolean(id)))];
  if (autopilotIds.length) {
    await prisma.autopilotRun.updateMany({
      where: { id: { in: autopilotIds }, status: { in: ['PAUSED', 'COMPLETED', 'FAILED_SYSTEM'] } },
      data: { status: 'RUNNING', paused_reason: null, ended_at: null },
    });
  }
  return autopilotIds;
}

async function preauthorizeBrowserJobs(
  tx: Prisma.TransactionClient,
  jobs: { id: string; apply_target: string | null; url: string }[],
  autoSubmit: boolean,
) {
  const jobIds = jobs.map((j) => j.id);
  if (jobIds.length === 0) return;
  await tx.job.updateMany({
    where: { id: { in: jobIds }, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
    data: { status: 'APPROVED', last_error: null, retry_count: 0, next_retry_at: null },
  });
  const latestApps = await tx.application.findMany({
    where: { job_id: { in: jobIds } },
    orderBy: [{ job_id: 'asc' }, { timestamp: 'desc' }],
    distinct: ['job_id'],
    select: { id: true },
  });
  if (latestApps.length > 0) {
    await tx.application.updateMany({
      where: { id: { in: latestApps.map((a) => a.id) } },
      data: { status: 'APPROVED' },
    });
  }
  await tx.waitpoint.updateMany({
    where: { job_key: { in: jobIds }, kind: WaitpointKind.CONFIRM_SUBMIT, status: 'OPEN' },
    data: { status: 'EXPIRED' },
  });
  await tx.waitpoint.createMany({
    data: jobs.map((job) => {
      const applyUrl = job.apply_target || job.url;
      return {
        job_key: job.id,
        kind: WaitpointKind.CONFIRM_SUBMIT,
        reason_code: WaitpointKind.CONFIRM_SUBMIT,
        scope_type: 'JOB',
        scope_key: job.id,
        resource_hash: '',
        status: autoSubmit ? 'RESOLVED' : 'OPEN',
        resolution: autoSubmit ? { confirmed: true, mode: 'full_autopilot_run' } : undefined,
        resolved_at: autoSubmit ? new Date() : undefined,
        prompt: {
          summary: autoSubmit
            ? 'Full autopilot är godkänd för det här jobbet: fyll formulär, ladda upp CV och skicka om inga blockerare uppstår.'
            : 'Granska och godkänn ansökan innan den skickas. Agenten fyller formuläret men klickar inte slutligt skicka utan ditt godkännande.',
          applyUrl,
          filled: [],
          missing: [],
          provider: providerForApplyUrl(applyUrl),
          stageReport: [],
        },
      };
    }),
  });
}

export async function createApplyRun(args: {
  user: User;
  jobIds?: string[];
  maxJobs?: number;
  mode?: string;
  speedProfile?: string;
}) {
  const maxJobs = Math.min(Math.max(args.maxJobs ?? 100, 1), 100);
  const where = args.jobIds?.length
    ? { user_id: args.user.id, id: { in: args.jobIds }, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED', 'SUBMIT_UNVERIFIED'] } }
    : { user_id: args.user.id, status: { in: ['DRAFTED', 'SCORED', 'RANKED', 'FAILED'] } };

  const jobs = await prisma.job.findMany({
    where,
    orderBy: [{ score: 'desc' }, { created_at: 'desc' }],
    take: maxJobs,
    select: {
      id: true,
      title: true,
      company: true,
      apply_method: true,
      apply_target: true,
      url: true,
      status: true,
    },
  });

  const browserJobs = jobs.filter((job) => ['FORM', 'EXTERNAL'].includes(job.apply_method ?? '') && Boolean(job.apply_target || job.url));
  const emailJobs = jobs.filter((job) => job.apply_method === 'EMAIL' && Boolean(job.apply_target));
  const skipped = jobs.filter((job) => !browserJobs.some((b) => b.id === job.id) && !emailJobs.some((e) => e.id === job.id));

  const prefs = parsePreferences(args.user.preferences_json);
  const prepareOnly = args.mode === 'PREPARE_ONLY';
  const autoSubmit = !prepareOnly && prefs.auto_submit === true;

  const transactionResult = await prisma.$transaction(async (tx) => {
    const created = await tx.applyRun.create({
      data: {
        user_id: args.user.id,
        status: ApplyRunStatus.RUNNING,
        mode: args.mode ?? 'FULL_AUTOPILOT',
        speed_profile: args.speedProfile ?? 'AGGRESSIVE_HUMAN',
        total: 0,
        settings_json: JSON.stringify({
          source: args.jobIds?.length ? 'selected_jobs' : 'autopilot_backlog',
          requested: jobs.length,
          emailJobs: emailJobs.length,
          skipped: skipped.length,
          autoSubmit,
          prepareOnly,
        }),
      },
    });

    const queuedJobs: typeof browserJobs = [];
    for (const job of browserJobs) {
      // SQLite serializes writers; the partial unique index installed by the
      // local migration is the final cross-command duplicate guard.
      const existing = await tx.applyTask.findFirst({
        where: { user_id: args.user.id, job_id: job.id, status: { in: ACTIVE_OR_UNCERTAIN_TASK_STATUSES } },
        select: { id: true },
      });
      if (existing) continue;

      const applyUrl = job.apply_target || job.url;
      await tx.applyTask.create({
        data: {
          user_id: args.user.id,
          apply_run_id: created.id,
          job_id: job.id,
          status: ApplyTaskStatus.QUEUED,
          phase: 'QUEUED',
          provider: providerForApplyUrl(applyUrl),
          prepare_only: prepareOnly,
          next_attempt_at: new Date(),
          stage_report: {
            jobTitle: job.title,
            company: job.company,
            applyUrl,
          },
        },
      });
      queuedJobs.push(job);
    }

    await preauthorizeBrowserJobs(tx, queuedJobs, autoSubmit);

    if (skipped.length > 0) {
      await tx.applyTask.createMany({
        data: skipped.map((job) => {
          const applyUrl = job.apply_target || job.url;
          return {
            user_id: args.user.id,
            apply_run_id: created.id,
            job_id: job.id,
            status: ApplyTaskStatus.SKIPPED,
            phase: 'UNSUPPORTED_APPLY_METHOD',
            provider: providerForApplyUrl(applyUrl),
            last_error: 'Jobbet saknar automatiserbar apply-metod eller apply-url.',
            stage_report: { jobTitle: job.title, company: job.company },
          };
        }),
      });
    }

    await tx.applyRun.update({
      where: { id: created.id },
      data: { total: queuedJobs.length + skipped.length },
    });
    return { created, queuedJobs };
  }, { timeout: 20_000, maxWait: 10_000 });

  const run = transactionResult.created;
  const queuedBrowserJobs = transactionResult.queuedJobs;

  await Promise.all(
    queuedBrowserJobs.map((job) =>
      recordEvent({
        jobKey: job.id,
        type: JobEventType.QUEUED,
        payload: { reason: 'full_autopilot_run', applyRunId: run.id },
        source: 'autopilot',
      }),
    ),
  );

  const emailResults: { jobId: string; result: TierResult }[] = [];
  for (const job of emailJobs) {
    const result = await applyTiered(args.user, job.id);
    emailResults.push({ jobId: job.id, result });
  }

  const refreshed = await refreshApplyRunCounts(run.id);
  return {
    run: refreshed,
    summary: {
      requested: jobs.length,
      browserQueued: queuedBrowserJobs.length,
      emailHandled: emailResults.length,
      skipped: skipped.length,
      emailResults,
    },
  };
}

/**
 * Bridge legacy APPROVED jobs into the durable runner.
 *
 * Older UI/batch paths only changed Job/Application status. The browser worker
 * claims ApplyTask rows, so those jobs otherwise looked approved while the
 * durable queue stayed empty. This sweep is deliberately idempotent: any job
 * that has ever received an ApplyTask is left to that task's retry lifecycle.
 */
export async function backfillApprovedApplyTasks(args?: {
  limit?: number;
  dryRun?: boolean;
}) {
  const limit = Math.min(Math.max(args?.limit ?? 100, 1), 500);
  const approved = await prisma.job.findMany({
    where: {
      status: 'APPROVED',
      apply_method: { in: ['FORM', 'EXTERNAL'] },
      OR: [{ apply_target: { not: null } }, { url: { not: '' } }],
    },
    orderBy: [{ score: 'desc' }, { created_at: 'asc' }],
    take: limit,
    select: { id: true, user_id: true },
  });
  if (approved.length === 0) return { candidates: 0, queued: 0, runIds: [] as string[] };

  const existing = await prisma.applyTask.findMany({
    where: { job_id: { in: approved.map((job) => job.id) } },
    select: { job_id: true },
  });
  const existingJobIds = new Set(existing.map((task) => task.job_id));
  const candidates = approved.filter((job) => !existingJobIds.has(job.id) && Boolean(job.user_id));
  if (args?.dryRun || candidates.length === 0) {
    return { candidates: candidates.length, queued: 0, runIds: [] as string[] };
  }

  const byUser = new Map<string, string[]>();
  for (const job of candidates) {
    const ids = byUser.get(job.user_id) ?? [];
    ids.push(job.id);
    byUser.set(job.user_id, ids);
  }

  const users = await prisma.user.findMany({
    where: { id: { in: [...byUser.keys()] } },
  });
  const runIds: string[] = [];
  let queued = 0;
  for (const user of users) {
    const jobIds = byUser.get(user.id) ?? [];
    if (jobIds.length === 0) continue;
    const created = await createApplyRun({
      user,
      jobIds,
      maxJobs: jobIds.length,
      mode: 'FULL_AUTOPILOT',
      speedProfile: 'AGGRESSIVE_HUMAN',
    });
    runIds.push(created.run.id);
    queued += created.summary.browserQueued;
  }
  return { candidates: candidates.length, queued, runIds };
}
