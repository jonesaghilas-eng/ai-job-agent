import { NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { ApplyTaskStatus, refreshApplyRunCounts, TERMINAL } from '@/lib/apply/run';
import {
  APPLY_PHASE_TIMEOUT_MS,
  APPLY_TOTAL_MAX_ATTEMPTS,
  nextApplyPhaseAttempt,
} from '@/lib/apply/retry-policy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Deterministic dead-ends: re-running these opens a fresh browser session and
// reaches the exact same wall, so we never reschedule them (that was the worker
// "working in vain" — NO_FORM_FOUND ×5 etc.). Human-blocked ones wait for the
// user, not for a retry.
const TERMINAL_PHASES = new Set<string>([
  'JOB_CLOSED',
  'SUBMIT_CONFIRMATION_REQUIRED',
  'MISSING_TRUTHFUL',
  'MISSING_TRUTHFUL_INFORMATION',
]);
function isTerminalPhase(phase: string | null | undefined): boolean {
  if (!phase) return false;
  return TERMINAL_PHASES.has(String(phase));
}
const RETRY_STATUSES = new Set<string>([ApplyTaskStatus.RETRY_SCHEDULED]);

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  let body: {
    taskId?: string;
    jobKey?: string;
    workerId?: string;
    attempt?: number;
    cancelEpoch?: number;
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

  if (
    !body.taskId
    || typeof body.workerId !== 'string'
    || !body.workerId
    || !Number.isSafeInteger(body.attempt)
    || Number(body.attempt) < 1
    || !Number.isSafeInteger(body.cancelEpoch)
    || Number(body.cancelEpoch) < 0
  ) {
    return NextResponse.json({ success: false, error: 'TASK_FENCE_REQUIRED' }, { status: 400 });
  }

  const task = await prisma.applyTask.findUnique({ where: { id: body.taskId } });
  if (!task) return NextResponse.json({ success: true, ignored: true });
  if (body.jobKey && body.jobKey !== task.job_id) {
    return NextResponse.json({ success: false, error: 'TASK_JOB_MISMATCH' }, { status: 409 });
  }

  const requested = body.status && Object.values(ApplyTaskStatus).includes(body.status as ApplyTaskStatus)
    ? body.status
    : task.status;
  // Once submit may have happened, only verification is safe. A fresh browser
  // retry could create a duplicate real application.
  const effectiveStatus = requested;
  const immutable = new Set<ApplyTaskStatus>([
    ApplyTaskStatus.POSSIBLY_COMMITTED,
    ApplyTaskStatus.UNKNOWN_EXTERNAL_STATE,
    ApplyTaskStatus.SUBMITTED_VERIFIED,
    ApplyTaskStatus.SKIPPED,
  ]);
  if (immutable.has(task.status as ApplyTaskStatus)) {
    if (requested === task.status) return NextResponse.json({ success: true, ignored: true });
    return NextResponse.json({ success: false, error: 'TERMINAL_TASK_IMMUTABLE' }, { status: 409 });
  }

  if (
    task.worker_id !== body.workerId
    || task.attempt_count !== body.attempt
    || task.cancel_epoch !== body.cancelEpoch
    || !task.lease_until
    || task.lease_until.getTime() <= Date.now()
  ) {
    return NextResponse.json({ success: false, error: 'STALE_TASK_FENCE' }, { status: 409 });
  }
  if (
    task.status === ApplyTaskStatus.SUBMIT_UNVERIFIED
    && requested !== ApplyTaskStatus.SUBMIT_UNVERIFIED
  ) {
    return NextResponse.json({ success: false, error: 'UNCERTAIN_TASK_REQUIRES_VERIFIER' }, { status: 409 });
  }
  const effectivePhase = requested === ApplyTaskStatus.SUBMIT_UNVERIFIED
    ? 'VERIFYING_SUBMISSION'
    : body.phase ?? task.phase;
  const retryDelayMs = Math.min(5 * 60 * 1000, 20_000 * Math.max(task.attempt_count, 1));
  const phaseAttempt = requested === ApplyTaskStatus.RETRY_SCHEDULED
    ? nextApplyPhaseAttempt(task.attempt_phase, task.phase_attempt_count, effectivePhase)
    : null;
  // A deterministic dead-end must not be rescheduled — go terminal immediately so
  // the worker stops re-opening browsers for a wall it can't get past.
  const terminal = isTerminalPhase(effectivePhase);
  const retryExhausted = Boolean(phaseAttempt?.exhausted) || task.attempt_count >= APPLY_TOTAL_MAX_ATTEMPTS;
  const nextAttemptAt = RETRY_STATUSES.has(effectiveStatus) && !terminal && !retryExhausted
    ? new Date(Date.now() + retryDelayMs)
    : null;
  const finalStatus = terminal
    ? effectiveStatus === ApplyTaskStatus.RETRY_SCHEDULED
      ? ApplyTaskStatus.FAILED
      : effectiveStatus
    : requested === ApplyTaskStatus.RETRY_SCHEDULED && retryExhausted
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
    phase_deadline_at: finalStatus === ApplyTaskStatus.BROWSER_RUNNING
      ? new Date(Date.now() + APPLY_PHASE_TIMEOUT_MS)
      : null,
  };
  if (finalStatus === ApplyTaskStatus.BROWSER_RUNNING) {
    data.last_progress_at = new Date();
    if (task.phase !== effectivePhase) data.phase_started_at = new Date();
  }
  if (phaseAttempt) {
    data.attempt_phase = phaseAttempt.phase;
    data.phase_attempt_count = phaseAttempt.count;
    if (retryExhausted) {
      data.last_error = body.lastError
        ?? `Samma fas misslyckades ${phaseAttempt.count} gånger och stoppades för diagnostik`;
    }
  }
  if (body.stageReport !== undefined) {
    data.stage_report = body.stageReport as Prisma.InputJsonValue;
  }

  await runAsOperator(async () => {
    const updated = await prisma.applyTask.updateMany({
      where: {
        id: task.id,
        status: task.status,
        worker_id: body.workerId,
        attempt_count: body.attempt,
        cancel_epoch: body.cancelEpoch,
        lease_until: { gt: new Date() },
      },
      data,
    });
    if (updated.count !== 1) throw new Error('STALE_TASK_FENCE');
  });
  // Only recount the apply-run on terminal transitions; intermediate progress
  // updates (BROWSER_RUNNING, etc.) don't need the expensive aggregation.
  if (TERMINAL.has(finalStatus)) {
    const run = await refreshApplyRunCounts(task.apply_run_id);
    return NextResponse.json({ success: true, run });
  }
  return NextResponse.json({ success: true });
}
