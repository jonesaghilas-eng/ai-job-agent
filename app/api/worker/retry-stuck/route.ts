import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Walls that are NOW solvable because Gmail read + session import exist: email/2FA
// verification and login/account flows. NOT the genuinely-dead ones (no form, job
// closed, missing truthful info) — those stay FAILED so we don't loop pointlessly.
const SOLVABLE = /email|2fa|mfa|verif|kod|code|login|account|konto|auth|magic|session_imported|answered_inline/i;
const DEAD = /NO_FORM_FOUND|JOB_CLOSED|MISSING_TRUTHFUL|EMPTY_FORM_LOOP|SUBMIT_CONFIRMATION_REQUIRED/i;
// With ?deep=true, also requeue failures that are usually engine-caused rather
// than truly dead — empty-form loops and "no form found" typically mean the AI
// layer couldn't act (e.g. after an LLM/API outage or bugfix), not that the job
// is unapplyable. Truly-dead stays dead: closed jobs, missing truthful info.
const DEEP_DEAD = /JOB_CLOSED|MISSING_TRUTHFUL|SUBMIT_CONFIRMATION_REQUIRED/i;

/**
 * One-time bounded requeue of stuck FAILED apply-tasks that hit a now-solvable
 * wall (email/2FA/login) — conditions changed (Gmail read / session import), so
 * give them a fresh shot. SUBMIT_UNVERIFIED is left alone (duplicate guard).
 * `?deep=true` widens to engine-caused failures after an engine fix.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();
  const deep = new URL(req.url).searchParams.get('deep') === 'true';

  const result = await runAsOperator(async () => {
    const failed = await prisma.applyTask.findMany({
      where: { status: ApplyTaskStatus.FAILED },
      select: { id: true, phase: true, apply_run_id: true, job_id: true },
    });
    const jobs = await prisma.job.findMany({
      where: { id: { in: [...new Set(failed.map((t) => t.job_id))] } },
      select: { id: true, status: true },
    });
    const jobStatus = new Map(jobs.map((j) => [j.id, j.status]));

    const targets = failed.filter((t) => {
      const phase = String(t.phase ?? '');
      const js = jobStatus.get(t.job_id);
      if (js === 'APPLIED' || js === 'REJECTED' || js === 'DISCARDED') return false;
      if (deep) return !DEEP_DEAD.test(phase); // engine fix: retry everything not truly dead
      if (DEAD.test(phase)) return false;
      return SOLVABLE.test(phase) || !phase; // solvable wall, or unknown → give one more shot
    });
    if (targets.length === 0) return { requeued: 0 };

    await prisma.applyTask.updateMany({
      where: { id: { in: targets.map((t) => t.id) } },
      // Reset attempt_count so the claim route (MAX_ATTEMPTS) will serve them again —
      // justified because the blocking condition (no Gmail read / no session) changed.
      data: { status: ApplyTaskStatus.QUEUED, phase: 'RETRY_AFTER_UNBLOCK', attempt_count: 0, attempt_phase: null, phase_attempt_count: 0, phase_started_at: null, phase_deadline_at: null, next_attempt_at: new Date(), lease_until: null, worker_id: null, last_error: null },
    });
    await prisma.job.updateMany({
      where: { id: { in: targets.map((t) => t.job_id) }, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
      data: { status: 'APPROVED', last_error: null, next_retry_at: null },
    });
    await Promise.all([...new Set(targets.map((t) => t.apply_run_id))].map((runId) => refreshApplyRunCounts(runId)));
    return { requeued: targets.length };
  });

  return NextResponse.json({ success: true, ...result });
}
