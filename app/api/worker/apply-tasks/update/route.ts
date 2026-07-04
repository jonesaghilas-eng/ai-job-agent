import { NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_ATTEMPTS = 5;
const MAX_SUBMIT_UNVERIFIED_ATTEMPTS = Math.max(1, Number(process.env.MAX_SUBMIT_UNVERIFIED_ATTEMPTS ?? '1'));

// Deterministic dead-ends: re-running these opens a fresh browser session and
// reaches the exact same wall, so we never reschedule them (that was the worker
// "working in vain" — NO_FORM_FOUND ×5 etc.). Human-blocked ones wait for the
// user, not for a retry. Match on the phase with the ESCALATE_BROWSERBASE_ prefix
// stripped so escalated variants are caught too.
const TERMINAL_PHASES = new Set<string>([
  'NO_FORM_FOUND',
  'TEAMTAILOR_EMPTY_FORM_LOOP',
  'GENERIC_EMPTY_FORM_LOOP',
  'AUTH_ROBOT_LOCAL_RETRY',
  'LOGIN_ACCOUNT_AUTOMATION_RETRY',
  'JOB_CLOSED',
  'SUBMIT_CONFIRMATION_REQUIRED',
  'MISSING_TRUTHFUL',
  'BROWSERBASE_NOT_CONFIGURED',
]);
function isTerminalPhase(phase: string | null | undefined): boolean {
  if (!phase) return false;
  return TERMINAL_PHASES.has(String(phase).replace(/^ESCALATE_BROWSERBASE_/, ''));
}
const RETRY_STATUSES = new Set<string>([ApplyTaskStatus.RETRY_SCHEDULED]);

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  let body: {
    taskId?: string;
    jobKey?: string;
    status?: string;
    phase?: string;
    provider?: string;
    liveViewUrl?: string | null;
    browserSessionId?: string | null;
    stageReport?: unknown;
    lastError?: string | null;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const task = body.taskId
    ? await prisma.applyTask.findUnique({ where: { id: body.taskId } })
    : body.jobKey
      ? await prisma.applyTask.findFirst({
          where: {
            job_id: body.jobKey,
            status: {
              in: [
                ApplyTaskStatus.BROWSER_RUNNING,
                ApplyTaskStatus.RETRY_SCHEDULED,
                ApplyTaskStatus.QUEUED,
                ApplyTaskStatus.BLOCKED_HUMAN,
                ApplyTaskStatus.SUBMIT_UNVERIFIED,
                ApplyTaskStatus.FAILED,
                ApplyTaskStatus.SKIPPED,
              ],
            },
          },
          orderBy: { updated_at: 'desc' },
        })
      : null;
  if (!task) return NextResponse.json({ success: true, ignored: true });

  const requested = body.status && Object.values(ApplyTaskStatus).includes(body.status as ApplyTaskStatus)
    ? body.status
    : task.status;
  const shouldRetryUnverifiedSubmit =
    requested === ApplyTaskStatus.SUBMIT_UNVERIFIED &&
    task.attempt_count < MAX_SUBMIT_UNVERIFIED_ATTEMPTS;
  const effectiveStatus = shouldRetryUnverifiedSubmit ? ApplyTaskStatus.RETRY_SCHEDULED : requested;
  const effectivePhase = shouldRetryUnverifiedSubmit
    ? 'SUBMIT_UNVERIFIED_RETRY_SCHEDULED'
    : body.phase ?? task.phase;
  const retryDelayMs = effectivePhase === 'BROWSERBASE_QUOTA_EXHAUSTED'
    ? 30 * 60 * 1000
    : String(effectivePhase).startsWith('ESCALATE_BROWSERBASE')
      ? 5_000
      : Math.min(5 * 60 * 1000, 20_000 * Math.max(task.attempt_count, 1));
  // A deterministic dead-end must not be rescheduled — go terminal immediately so
  // the worker stops re-opening browsers for a wall it can't get past.
  const terminal = isTerminalPhase(effectivePhase);
  const nextAttemptAt = RETRY_STATUSES.has(effectiveStatus) && !terminal
    ? new Date(Date.now() + retryDelayMs)
    : null;
  const finalStatus = terminal
    ? effectiveStatus === ApplyTaskStatus.RETRY_SCHEDULED
      ? ApplyTaskStatus.FAILED
      : effectiveStatus
    : requested === ApplyTaskStatus.RETRY_SCHEDULED && task.attempt_count >= MAX_ATTEMPTS
      ? ApplyTaskStatus.FAILED
      : effectiveStatus;

  const data: Prisma.ApplyTaskUpdateInput = {
    status: finalStatus,
    phase: effectivePhase,
    provider: body.provider ?? task.provider,
    live_view_url: body.liveViewUrl ?? task.live_view_url,
    browser_session_id: body.browserSessionId ?? task.browser_session_id,
    last_error: body.lastError ?? task.last_error,
    // Re-arm the lease whenever the worker says it's actively running — a
    // BROWSER_RUNNING row must never sit with a NULL/expired lease (orphan risk).
    lease_until: finalStatus === ApplyTaskStatus.BROWSER_RUNNING ? new Date(Date.now() + 15 * 60 * 1000) : null,
    worker_id: finalStatus === ApplyTaskStatus.BROWSER_RUNNING ? task.worker_id : null,
    next_attempt_at: nextAttemptAt,
  };
  if (body.stageReport !== undefined) {
    data.stage_report = body.stageReport as Prisma.InputJsonValue;
  }

  await runAsOperator(async () => {
    await prisma.applyTask.update({ where: { id: task.id }, data });
  });
  const run = await refreshApplyRunCounts(task.apply_run_id);
  return NextResponse.json({ success: true, run });
}
