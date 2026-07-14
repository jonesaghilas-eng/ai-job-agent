import { NextResponse } from 'next/server';
import { Prisma, type User } from '@prisma/client';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { parsePreferences } from '@/lib/preferences';
import { getApplyProfile } from '@/lib/profile';
import { ensureApplyAccountCredentials } from '@/lib/apply-account';
import { ApplyTaskStatus } from '@/lib/apply/run';
import { stagehandLlmConfigForUser } from '@/lib/ai-tasks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LEASE_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;

export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  const now = new Date();
  const workerId = req.headers.get('x-worker-id') || 'railway-worker';
  const limit = Math.min(
    Math.max(Number(new URL(req.url).searchParams.get('limit') ?? '10'), 1),
    10,
  );

  await runAsOperator(async () => {
    // A BROWSER_RUNNING task with a NULL lease is orphaned (lease expired mid-run,
    // the update route re-set BROWSER_RUNNING without re-arming the lease, then the
    // worker died) — sweep those too once they're a lease window old, or they hang forever.
    const stale = await prisma.applyTask.findMany({
      where: {
        status: ApplyTaskStatus.BROWSER_RUNNING,
        OR: [
          { lease_until: { lt: now } },
          {
            lease_until: null,
            updated_at: { lt: new Date(now.getTime() - LEASE_MS) },
          },
        ],
      },
      select: { id: true, attempt_count: true },
      take: 50,
    });
    const failedIds = stale.filter((t) => t.attempt_count >= MAX_ATTEMPTS).map((t) => t.id);
    const retryIds = stale.filter((t) => t.attempt_count < MAX_ATTEMPTS).map((t) => t.id);
    await Promise.all([
      failedIds.length > 0
        ? prisma.applyTask.updateMany({
            where: { id: { in: failedIds }, status: ApplyTaskStatus.BROWSER_RUNNING },
            data: {
              status: ApplyTaskStatus.FAILED,
              phase: 'LEASE_EXPIRED',
              lease_until: null,
              worker_id: null,
              last_error: 'Worker lease expired after max attempts',
            },
          })
        : Promise.resolve(),
      retryIds.length > 0
        ? prisma.applyTask.updateMany({
            where: { id: { in: retryIds }, status: ApplyTaskStatus.BROWSER_RUNNING },
            data: {
              status: ApplyTaskStatus.RETRY_SCHEDULED,
              phase: 'LEASE_EXPIRED_RETRY',
              lease_until: null,
              worker_id: null,
              next_attempt_at: now,
            },
          })
        : Promise.resolve(),
    ]);

    // Keep queue state truthful. Tasks at the retry ceiling used to remain
    // QUEUED forever even though the claim query could never select them.
    await prisma.applyTask.updateMany({
      where: {
        status: { in: [ApplyTaskStatus.QUEUED, ApplyTaskStatus.RETRY_SCHEDULED] },
        attempt_count: { gte: MAX_ATTEMPTS },
      },
      data: {
        status: ApplyTaskStatus.FAILED,
        phase: 'MAX_ATTEMPTS_EXHAUSTED',
        lease_until: null,
        worker_id: null,
        next_attempt_at: null,
        last_error: 'Retry budget exhausted; requires an explicit retry or new information',
      },
    });
  });

  const tasks = await prisma.applyTask.findMany({
    where: {
      status: { in: [ApplyTaskStatus.QUEUED, ApplyTaskStatus.RETRY_SCHEDULED] },
      OR: [{ next_attempt_at: null }, { next_attempt_at: { lte: now } }],
      attempt_count: { lt: MAX_ATTEMPTS },
    },
    orderBy: [{ updated_at: 'asc' }],
    take: 30,
  });
  const taskJobs = await prisma.job.findMany({
    where: { id: { in: [...new Set(tasks.map((task) => task.job_id))] } },
    select: {
      id: true,
      status: true,
      apply_method: true,
      apply_target: true,
      url: true,
      company: true,
    },
  });
  const taskJobById = new Map(taskJobs.map((job) => [job.id, job]));

  // Portals (by company) the owner must connect a session for — skip their sibling
  // jobs instead of grinding the same login/CAPTCHA wall, and keep flowing to others.
  const taskOwners = await prisma.user.findMany({
    where: { id: { in: [...new Set(tasks.map((t) => t.user_id).filter((x): x is string => Boolean(x)))] } },
    select: { id: true, preferences_json: true },
  });
  const sessionNeededByUser = new Map(
    taskOwners.map((u) => [u.id, new Set(parsePreferences(u.preferences_json).apply_session_needed.map((c) => c.toLowerCase()))]),
  );

  const claimed: typeof tasks = [];
  const usedProviders = new Set<string>();
  const usedUsers = new Set<string>();
  // Batch park non-claimable tasks instead of issuing one UPDATE per row.
  const parkGroups = new Map<string, { ids: string[]; data: Prisma.ApplyTaskUpdateManyMutationInput }>();
  const claimCandidates: typeof tasks = [];
  for (const task of tasks) {
    const taskJob = taskJobById.get(task.job_id);
    // Portal needs a session the user hasn't connected → don't run the browser and
    // hit the same wall; park it (BLOCKED_HUMAN) and move on to applyable jobs.
    const company = (taskJob?.company ?? '').toLowerCase();
    if (company && task.user_id && sessionNeededByUser.get(task.user_id)?.has(company)) {
      const key = 'BLOCKED_HUMAN|PORTAL_SESSION_NEEDED';
      const group = parkGroups.get(key) ?? { ids: [], data: { status: ApplyTaskStatus.BLOCKED_HUMAN, phase: 'PORTAL_SESSION_NEEDED', lease_until: null, worker_id: null, next_attempt_at: null, last_error: 'Väntar på att du kopplar din inloggning för den här portalen' } };
      group.ids.push(task.id);
      parkGroups.set(key, group);
      continue;
    }
    // SUBMIT_UNVERIFIED jobs are also non-claimable: a submit was clicked without
    // confirmation, so an automatic re-run risks a duplicate application. A human
    // force-resume resets the job to APPROVED first, which re-enables claiming.
    const hasRunnableTarget =
      taskJob?.apply_method &&
      ['FORM', 'EXTERNAL'].includes(taskJob.apply_method) &&
      Boolean(taskJob.apply_target || taskJob.url);
    if (
      !taskJob ||
      ['APPLIED', 'REJECTED', 'DISCARDED', 'SUBMIT_UNVERIFIED'].includes(
        taskJob.status,
      ) ||
      !hasRunnableTarget
    ) {
      const parkStatus =
        taskJob?.status === 'APPLIED'
          ? ApplyTaskStatus.SUBMITTED_VERIFIED
          : taskJob?.status === 'SUBMIT_UNVERIFIED'
            ? ApplyTaskStatus.SUBMIT_UNVERIFIED
            : ApplyTaskStatus.SKIPPED;
      const phase =
        taskJob?.status === 'APPLIED'
          ? 'JOB_ALREADY_APPLIED'
          : taskJob?.status === 'SUBMIT_UNVERIFIED'
            ? 'JOB_SUBMIT_UNVERIFIED_PARKED'
            : !taskJob
              ? 'JOB_NOT_FOUND'
              : !taskJob.apply_method ||
                  !['FORM', 'EXTERNAL'].includes(taskJob.apply_method)
                ? 'JOB_APPLY_METHOD_NOT_BROWSER_RUNNABLE'
                : 'JOB_APPLY_URL_MISSING';
      const lastError = !taskJob
        ? 'Job row was not found for apply task'
        : !hasRunnableTarget
          ? 'Apply task is not browser-runnable: missing FORM/EXTERNAL method or application URL'
          : null;
      const key = `${parkStatus}|${phase}|${lastError ?? ''}`;
      const group = parkGroups.get(key) ?? { ids: [], data: { status: parkStatus, phase, lease_until: null, worker_id: null, next_attempt_at: null, last_error: lastError } };
      group.ids.push(task.id);
      parkGroups.set(key, group);
      continue;
    }
    claimCandidates.push(task);
  }

  await Promise.all(
    [...parkGroups.values()].map((group) =>
      group.ids.length > 0
        ? prisma.applyTask.updateMany({ where: { id: { in: group.ids } }, data: group.data }).catch(() => {})
        : Promise.resolve(),
    ),
  );

  for (const task of claimCandidates) {
    if (claimed.length >= limit) break;
    const provider = task.provider || 'Generic';
    if (usedProviders.has(provider)) continue;
    if (task.user_id && usedUsers.has(task.user_id)) continue;
    const updated = await prisma.applyTask.updateMany({
      where: {
        id: task.id,
        status: {
          in: [ApplyTaskStatus.QUEUED, ApplyTaskStatus.RETRY_SCHEDULED],
        },
        attempt_count: { lt: MAX_ATTEMPTS },
      },
      data: {
        status: ApplyTaskStatus.BROWSER_RUNNING,
        phase: 'CLAIMED',
        worker_id: workerId,
        lease_until: new Date(Date.now() + LEASE_MS),
        attempt_count: { increment: 1 },
      },
    });
    if (updated.count === 1) {
      usedProviders.add(provider);
      if (task.user_id) usedUsers.add(task.user_id);
      const fresh = await prisma.applyTask.findUnique({
        where: { id: task.id },
      });
      if (fresh) claimed.push(fresh);
    }
  }

  const jobs = await prisma.job.findMany({
    where: {
      id: { in: claimed.map((t) => t.job_id) },
      apply_method: { in: ['FORM', 'EXTERNAL'] },
      OR: [{ apply_target: { not: null } }, { url: { not: '' } }],
    },
    select: {
      id: true,
      title: true,
      company: true,
      apply_target: true,
      url: true,
      user_id: true,
    },
  });
  const returnedJobIds = new Set(jobs.map((job) => job.id));
  const claimedWithoutJob = claimed.filter(
    (task) => !returnedJobIds.has(task.job_id),
  );
  if (claimedWithoutJob.length > 0) {
    await prisma.applyTask
      .updateMany({
        where: { id: { in: claimedWithoutJob.map((task) => task.id) } },
        data: {
          status: ApplyTaskStatus.SKIPPED,
          phase: 'CLAIMED_JOB_FILTERED_OUT',
          lease_until: null,
          worker_id: null,
          next_attempt_at: null,
          last_error:
            'Claimed task had no runnable browser job after filtering',
        },
      })
      .catch(() => {});
  }
  const [resolvedAnswers, confirmedSubmit] = await Promise.all([
    prisma.waitpoint.findMany({
      where: {
        job_key: { in: jobs.map((j) => j.id) },
        status: 'RESOLVED',
        kind: 'ANSWER_QUESTION',
      },
      orderBy: { resolved_at: 'desc' },
      select: { job_key: true, resolution: true },
      take: 100,
    }),
    prisma.waitpoint.findMany({
      where: {
        job_key: { in: jobs.map((j) => j.id) },
        status: 'RESOLVED',
        kind: 'CONFIRM_SUBMIT',
      },
      select: { job_key: true },
      take: 100,
    }),
  ]);
  const confirmed = new Set(confirmedSubmit.map((w) => w.job_key));
  const transientAnswersByJob = new Map<string, Record<string, string>>();
  for (const wp of resolvedAnswers) {
    if (transientAnswersByJob.has(wp.job_key)) continue;
    const resolution =
      wp.resolution && typeof wp.resolution === 'object'
        ? (wp.resolution as Record<string, unknown>)
        : {};
    const answers = Array.isArray(resolution.answers) ? resolution.answers : [];
    const values: Record<string, string> = {};
    for (const item of answers) {
      if (!item || typeof item !== 'object') continue;
      const answer = item as {
        label?: unknown;
        value?: unknown;
        transient?: unknown;
      };
      if (
        answer.transient !== true ||
        typeof answer.label !== 'string' ||
        typeof answer.value !== 'string'
      )
        continue;
      const key = answer.label
        .toLowerCase()
        .replace(/[^a-z0-9åäö]+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 60);
      if (key && answer.value.trim()) values[key] = answer.value.trim();
    }
    if (Object.keys(values).length > 0)
      transientAnswersByJob.set(wp.job_key, values);
  }
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const owners = await prisma.user.findMany({
    where: { id: { in: [...new Set(jobs.map((j) => j.user_id))] } },
    select: {
      id: true,
      name: true,
      email: true,
      gmail_email: true,
      cv_text: true,
      cv_filename: true,
      cv_mime: true,
      cv_file: true,
      preferences_json: true,
      default_provider: true,
      default_model: true,
      premium_model: true,
    },
  });
  const prefsEntries = await Promise.all(
    owners.map(async (u) => {
      const p = parsePreferences(u.preferences_json);
      const credentials = await ensureApplyAccountCredentials(u).catch(
        () => null,
      );
      // Source-of-truth profile: ProfileNode + User fields. apply_profile is fallback.
      const applyProfile = await getApplyProfile(u as User);
      // Hand the worker the user's own LLM key so the local DOM-assist runs on
      // their cheapest capable model (no secret on the worker). Supports DeepSeek,
      // Alibaba/Qwen and OpenRouter.
      const stagehandLlm = await stagehandLlmConfigForUser(
        u as Parameters<typeof stagehandLlmConfigForUser>[0],
      ).catch(() => null);
      return [
        u.id,
        {
          contextId: p.browserbase_context_id || null,
          autoSubmit: p.auto_submit === true,
          browserHealth: p.browser_health,
          applyProfile,
          engineStats: p.apply_engine_stats,
          stagehandLlm,
          applyAccount: {
            name: u.name || null,
            email:
              credentials?.email ||
              applyProfile.email ||
              p.apply_account_email ||
              u.gmail_email ||
              u.email ||
              null,
            phone: applyProfile.phone || p.apply_phone || null,
            password: credentials?.password ?? null,
            autoCreate: credentials?.autoCreate ?? p.apply_account_auto_create,
          },
        },
      ] as const;
    }),
  );
  const prefsByUser = new Map(prefsEntries);

  const queue = claimed
    .map((task) => {
      const job = jobById.get(task.job_id);
      if (!job) return null;
      const prefs = prefsByUser.get(job.user_id);
      const autoSubmit = prefs?.autoSubmit ?? false;
      const readyToSubmit = confirmed.has(job.id) || autoSubmit;
      // If the user confirmed submit after a pause, keep the resume marker so the
      // worker can skip re-mapping already-filled fields.
      const phase = readyToSubmit && !autoSubmit ? 'WAITPOINT_CONFIRM_SUBMIT_RESOLVED' : task.phase;
      return {
        applyTaskId: task.id,
        applyRunId: task.apply_run_id,
        attemptCount: task.attempt_count,
        phase,
        userId: job.user_id,
        jobKey: job.id,
        applyUrl: job.apply_target ?? job.url,
        title: job.title,
        company: job.company,
        contextId: prefs?.contextId ?? null,
        autoSubmit,
        readyToSubmit,
        browserHealth: prefs?.browserHealth ?? [],
        applyProfile: prefs?.applyProfile ?? {},
        transientAnswers: transientAnswersByJob.get(job.id) ?? {},
        engineStats: prefs?.engineStats ?? {},
        skyvernLastRunAt: null,
        stagehandLlm: prefs?.stagehandLlm ?? null,
        applyAccount: prefs?.applyAccount ?? {
          email: null,
          password: null,
          autoCreate: false,
        },
      };
    })
    .filter(Boolean);

  return NextResponse.json({ success: true, queue });
}
