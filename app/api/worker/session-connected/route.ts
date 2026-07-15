import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { ApplyTaskStatus } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The user just signed in to portals in the agent's OWN local browser profile
 * (worker login mode) — cookies are already in place on the worker, so no import
 * is needed. Clear the "needs session" markers and requeue the jobs parked on
 * login/CAPTCHA walls; they re-park only if still walled. Worker-secret only.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  const body = await req.json().catch(() => null) as { userId?: string } | null;
  if (!body?.userId) {
    return NextResponse.json({ success: false, error: 'TENANT_USER_ID_REQUIRED' }, { status: 400 });
  }

  const result = await runAsOperator(async () => {
    const users = await prisma.user.findMany({
      where: { id: body.userId },
      select: { id: true, preferences_json: true },
    });
    let cleared = 0;
    for (const u of users) {
      const prefs = parsePreferences(u.preferences_json);
      if (prefs.apply_session_needed.length === 0) continue;
      cleared += prefs.apply_session_needed.length;
      await prisma.user.update({
        where: { id: u.id },
        data: { preferences_json: JSON.stringify(sanitizePreferences({ apply_session_needed: [] }, prefs)) },
      });
    }

    const AUTH = /login|auth|verif|konto|account|kod|code|2fa|robot|captcha|session/i;
    const stuck = await prisma.applyTask.findMany({
      where: { user_id: body.userId, status: { in: [ApplyTaskStatus.BLOCKED_HUMAN, ApplyTaskStatus.FAILED] } },
      select: { id: true, phase: true, job_id: true },
    });
    const targets = stuck.filter((t) => AUTH.test(String(t.phase ?? '')));
    let requeued = 0;
    if (targets.length > 0) {
      const upd = await prisma.applyTask.updateMany({
        where: { id: { in: targets.map((t) => t.id) } },
        data: { status: ApplyTaskStatus.QUEUED, phase: 'LOCAL_SESSION_CONNECTED_RETRY', attempt_count: 0, attempt_phase: null, phase_attempt_count: 0, phase_started_at: null, phase_deadline_at: null, next_attempt_at: new Date(), lease_until: null, worker_id: null, last_error: null },
      }).catch(() => ({ count: 0 }));
      requeued = upd.count;
      await prisma.job.updateMany({
        where: { id: { in: targets.map((t) => t.job_id) }, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
        data: { status: 'APPROVED', last_error: null, next_retry_at: null },
      }).catch(() => {});
    }
    return { cleared, requeued };
  });

  return NextResponse.json({ success: true, ...result });
}
