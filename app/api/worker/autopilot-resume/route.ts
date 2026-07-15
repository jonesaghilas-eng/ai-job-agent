import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, runWithTenant, setOperator } from '@/lib/tenant';
import { ensurePortalAccountCredentials } from '@/lib/apply-account';
import { resolveWaitpoint, WaitpointKind } from '@/lib/waitpoint';
import { ApplyRunStatus, ApplyTaskStatus, REQUEUE_AFTER_INPUT_STATUSES, providerForApplyUrl, refreshApplyRunCounts, resumeParentAutopilotRuns } from '@/lib/apply/run';
import { recordEvent, JobEventType } from '@/lib/events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function promptText(prompt: unknown): string {
  try {
    return JSON.stringify(prompt ?? {}).toLowerCase();
  } catch {
    return '';
  }
}

function isLoginAccountBlocker(text: string): boolean {
  return /login|logga in|konto|account|auth|sign in|sign up|register|registrera|lösenord|password|apply_account|candidate account/.test(text);
}

function isHardHumanBlocker(text: string): boolean {
  return /captcha|bankid|2fa|two[-\s]?factor|mfa|verification code|e-?postkod|sms-kod|engångskod|one[-\s]?time code|saknad sann|missing truthful|unknown factual|okänd information/.test(text);
}

async function resolveSoftWaitpointsForAutopilot(jobKey: string) {
  const open = await prisma.waitpoint.findMany({
    where: { job_key: jobKey, status: 'OPEN' },
    select: { id: true, kind: true, prompt: true },
  });
  const soft = open.filter((wp) => wp.kind !== 'SOLVE_CAPTCHA' && !isHardHumanBlocker(promptText(wp.prompt)));
  if (soft.length === 0) return { resolved: 0, hardOpen: open.length };

  await prisma.waitpoint.updateMany({
    where: { id: { in: soft.map((wp) => wp.id) }, status: 'OPEN' },
    data: {
      status: 'RESOLVED',
      resolved_at: new Date(),
      resolution: { confirmed: true, mode: 'autopilot_soft_blocker_retry' },
    },
  });
  await Promise.all(
    soft.map((wp) =>
      recordEvent({
        jobKey,
        type: JobEventType.WAITPOINT_RESOLVED,
        payload: { waitpoint_id: wp.id, kind: wp.kind, mode: 'autopilot_soft_blocker_retry' },
        source: 'autopilot',
      }),
    ),
  );
  return { resolved: soft.length, hardOpen: open.length - soft.length };
}

async function ensureDurableApplyTask(job: {
  id: string;
  user_id: string;
  title: string | null;
  company: string | null;
  apply_method: string | null;
  apply_target: string | null;
  url: string | null;
}) {
  const applyUrl = job.apply_target || job.url;
  if (!['FORM', 'EXTERNAL'].includes(job.apply_method ?? '') || !applyUrl) return null;

  await prisma.waitpoint.updateMany({
    where: { job_key: job.id, kind: WaitpointKind.CONFIRM_SUBMIT, status: 'OPEN' },
    data: { status: 'EXPIRED' },
  });
  const hasSubmitMandate = await prisma.waitpoint.count({
    where: { job_key: job.id, kind: WaitpointKind.CONFIRM_SUBMIT, status: 'RESOLVED' },
  });
  if (hasSubmitMandate === 0) {
    await prisma.waitpoint.create({
      data: {
        job_key: job.id,
        kind: WaitpointKind.CONFIRM_SUBMIT,
        status: 'RESOLVED',
        resolution: { confirmed: true, mode: 'full_autopilot_force_resume' },
        resolved_at: new Date(),
        prompt: {
          summary: 'Full autopilot är godkänd för det här jobbet: fyll formulär, ladda upp CV och skicka om inga blockerare uppstår.',
          applyUrl,
          filled: [],
          missing: [],
          provider: providerForApplyUrl(applyUrl),
          stageReport: [],
        },
      },
    });
  }
  const possibleSubmit = await prisma.submissionIntent.count({
    where: { job_key: job.id, status: { in: ['IN_FLIGHT', 'RECOVERING', 'VERIFIED'] } },
  });
  if (possibleSubmit > 0) return null;

  const recyclable = await prisma.applyTask.findMany({
    where: {
      job_id: job.id,
      status: {
        in: [
          ApplyTaskStatus.QUEUED,
          ApplyTaskStatus.BROWSER_RUNNING,
          ApplyTaskStatus.BLOCKED_HUMAN,
          ApplyTaskStatus.FAILED,
          ApplyTaskStatus.RETRY_SCHEDULED,
        ],
      },
    },
    select: { id: true, apply_run_id: true },
  });
  if (recyclable.length > 0) {
    await prisma.applyTask.updateMany({
      where: { id: { in: recyclable.map((task) => task.id) } },
      data: {
        user_id: job.user_id,
        status: ApplyTaskStatus.QUEUED,
        phase: 'AUTOPILOT_FORCE_RESUME',
        next_attempt_at: new Date(),
        lease_until: null,
        worker_id: null,
        last_error: null,
        attempt_count: 0,
        attempt_phase: null,
        phase_attempt_count: 0,
        phase_started_at: null,
        phase_deadline_at: null,
      },
    });
    const applyRunIds = [...new Set(recyclable.map((task) => task.apply_run_id))];
    await resumeParentAutopilotRuns(applyRunIds);
    await Promise.all(applyRunIds.map((runId) => refreshApplyRunCounts(runId)));
    return recyclable[0].apply_run_id;
  }

  const run = await prisma.applyRun.create({
    data: {
      status: ApplyRunStatus.RUNNING,
      mode: 'FULL_AUTOPILOT_FORCE_RESUME',
      speed_profile: 'AGGRESSIVE_HUMAN',
      total: 1,
      settings_json: JSON.stringify({ source: 'autopilot_resume', jobId: job.id }),
      tasks: {
        create: {
          user_id: job.user_id,
          job_id: job.id,
          status: ApplyTaskStatus.QUEUED,
          phase: 'AUTOPILOT_FORCE_RESUME',
          provider: providerForApplyUrl(applyUrl),
          next_attempt_at: new Date(),
          stage_report: { jobTitle: job.title, company: job.company, applyUrl },
        },
      },
    },
  });
  return run.id;
}

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  let body: { dryRun?: boolean; jobKey?: string };
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const dryRun = body.dryRun === true;

  const waitpoints = await runAsOperator(() =>
    prisma.waitpoint.findMany({
      where: {
        status: 'OPEN',
        kind: 'ANSWER_QUESTION',
        ...(body.jobKey ? { job_key: body.jobKey } : {}),
      },
      orderBy: { created_at: 'asc' },
      take: 50,
    }),
  );

  const jobs = await runAsOperator(() =>
    prisma.job.findMany({
      where: { id: { in: waitpoints.map((wp) => wp.job_key) } },
      select: { id: true, user_id: true, title: true, company: true, status: true, url: true, apply_target: true },
    }),
  );
  const jobsById = new Map(jobs.map((job) => [job.id, job]));
  const resumed: { waitpointId: string; jobKey: string; title?: string; company?: string; reason: string }[] = [];
  const skipped: { waitpointId: string; jobKey: string; reason: string }[] = [];

  for (const wp of waitpoints) {
    const job = jobsById.get(wp.job_key);
    const text = `${promptText(wp.prompt)} ${job?.title ?? ''} ${job?.company ?? ''}`.toLowerCase();
    if (!job) {
      skipped.push({ waitpointId: wp.id, jobKey: wp.job_key, reason: 'job_not_found' });
      continue;
    }
    if (!isLoginAccountBlocker(text)) {
      skipped.push({ waitpointId: wp.id, jobKey: wp.job_key, reason: 'not_login_account_blocker' });
      continue;
    }
    const user = await runAsOperator(() =>
      prisma.user.findUnique({ where: { id: job.user_id }, select: { id: true, email: true, gmail_email: true, preferences_json: true } }),
    );
    if (!user) {
      skipped.push({ waitpointId: wp.id, jobKey: wp.job_key, reason: 'user_not_found' });
      continue;
    }
    const credentials = await runWithTenant(user.id, () =>
      ensurePortalAccountCredentials(user, job.apply_target ?? job.url).catch(() => null),
    );
    const applyEmail = credentials?.email ?? null;
    if (!credentials?.email || !credentials.password) {
      skipped.push({ waitpointId: wp.id, jobKey: wp.job_key, reason: 'apply_account_credentials_missing' });
      continue;
    }
    if (dryRun) {
      resumed.push({
        waitpointId: wp.id,
        jobKey: wp.job_key,
        title: job.title,
        company: job.company,
        reason: credentials.generatedPassword ? 'dry_run_would_generate_apply_password' : 'dry_run_login_account_blocker',
      });
      continue;
    }

    await runWithTenant(user.id, async () => {
      await resolveWaitpoint({
        id: wp.id,
        resolution: {
          confirmed: true,
          mode: 'autopilot_resume_login_account',
          applyEmail,
          generatedPassword: credentials.generatedPassword,
        },
      });
      const tasks = await prisma.applyTask.findMany({
        where: {
          job_id: wp.job_key,
          status: { in: REQUEUE_AFTER_INPUT_STATUSES },
        },
        select: { id: true, apply_run_id: true },
      });
      if (tasks.length > 0) {
        await prisma.applyTask.updateMany({
          where: { id: { in: tasks.map((task) => task.id) } },
          data: {
            status: ApplyTaskStatus.QUEUED,
            phase: 'AUTOPILOT_RESUME_LOGIN_ACCOUNT',
            next_attempt_at: new Date(),
            lease_until: null,
            worker_id: null,
            last_error: null,
            attempt_count: 0,
            attempt_phase: null,
            phase_attempt_count: 0,
            phase_started_at: null,
            phase_deadline_at: null,
          },
        });
        const applyRunIds = [...new Set(tasks.map((task) => task.apply_run_id))];
        await resumeParentAutopilotRuns(applyRunIds);
        await Promise.all(applyRunIds.map((runId) => refreshApplyRunCounts(runId)));
      }
      await prisma.job.updateMany({
        where: { id: wp.job_key, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
        data: { status: 'APPROVED', last_error: null, next_retry_at: null },
      });
      await recordEvent({
        jobKey: wp.job_key,
        type: JobEventType.QUEUED,
        payload: { reason: 'autopilot_resume_login_account', waitpointId: wp.id },
        source: 'autopilot',
      });
    });
    resumed.push({ waitpointId: wp.id, jobKey: wp.job_key, title: job.title, company: job.company, reason: 'resumed_login_account_blocker' });
  }

  if (body.jobKey && resumed.length === 0 && !dryRun) {
    const job = await runAsOperator(() =>
      prisma.job.findUnique({
        where: { id: body.jobKey },
        select: { id: true, user_id: true, title: true, company: true, status: true, apply_method: true, apply_target: true, url: true },
      }),
    );
    if (job && !['APPLIED', 'REJECTED', 'DISCARDED'].includes(job.status)) {
      const latestWorkerError = await runAsOperator(() =>
        prisma.jobEvent.findFirst({
          where: { job_key: job.id, type: 'ERROR', source: 'worker' },
          orderBy: { occurred_at: 'desc' },
          select: { id: true },
        }),
      );
      if (latestWorkerError) {
        await runWithTenant(job.user_id, async () => {
          const blockerResolution = await resolveSoftWaitpointsForAutopilot(job.id);
          await prisma.job.updateMany({
            where: { id: job.id, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
            data: { status: 'APPROVED', last_error: null, next_retry_at: null },
          });
          const applyRunId = await ensureDurableApplyTask(job);
          await recordEvent({
            jobKey: job.id,
            type: JobEventType.QUEUED,
            payload: { reason: 'autopilot_resume_after_worker_patch', applyRunId, blockerResolution },
            source: 'autopilot',
          });
        });
        resumed.push({ waitpointId: '', jobKey: job.id, title: job.title, company: job.company, reason: 'requeued_after_worker_patch' });
      }
    }
  }

  return NextResponse.json({ success: true, dryRun, resumed, skipped });
}
