import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { connectBrowser, harvestSessionCookies, isBrowserbaseQuotaError, releaseBrowserSession } from '@/lib/browser';
import { saveApplySession, listApplySessions, normalizeImportedCookies } from '@/lib/apply-session';
import { prisma } from '@/lib/db';
import { ApplyTaskStatus } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/** Which portals the user already has a live session for. */
export async function GET() {
  return withUser(async (user) => NextResponse.json({ success: true, sessions: await listApplySessions(user.id) }));
}

/**
 * Two-step login so the user's own session becomes the agent's session:
 *   action=start  → open a live browser window (Browserbase) at the portal login;
 *                   the user logs in normally. Returns liveViewUrl + connectUrl.
 *   action=finish → read her real cookies from that window, store them encrypted
 *                   for FREE local reuse, and release the (billed) live session.
 */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({})) as { action?: string; provider?: string; connectUrl?: string; sessionId?: string; cookies?: unknown };
  const provider = (body.provider ?? 'Generic').trim();
  try {
    return await withUser(async (user) => {
      // FREE, no-Browserbase path: paste cookies exported from your own Chrome
      // (Cookie-Editor / EditThisCookie). We store them and requeue any jobs on
      // that portal that were parked waiting for a login.
      if (body.action === 'import') {
        const cookies = normalizeImportedCookies(body.cookies);
        const saved = await saveApplySession(user.id, provider, cookies);
        if (saved > 0) {
          // Requeue this user's jobs that STOPPED on a login/account/verification
          // wall — a saved session is exactly what unblocks them. Broader than an
          // exact provider match because most jobs are labeled 'Generic'; the worker
          // simply won't apply cookies whose domain doesn't match, so this is safe.
          // Must include SESSION/CAPTCHA/ROBOT: PORTAL_SESSION_NEEDED (set when the
          // worker hits a CAPTCHA/robot check during account automation) didn't match
          // any keyword here, so jobs stayed BLOCKED_HUMAN forever even after a
          // correct cookie import.
          const AUTH_PHASE = ['LOGIN', 'AUTH', 'ACCOUNT', 'VERIF', 'EMAIL_', '2FA', 'MFA', 'HANDOFF', 'SESSION_IMPORTED', 'SESSION_NEEDED', 'CAPTCHA', 'ROBOT'];
          const stuck = await prisma.applyTask.findMany({
            where: { user_id: user.id, status: { in: [ApplyTaskStatus.BLOCKED_HUMAN, ApplyTaskStatus.FAILED, ApplyTaskStatus.SUBMIT_UNVERIFIED] } },
            select: { id: true, phase: true, provider: true, apply_run_id: true },
          });
          const targets = stuck.filter((t) =>
            t.provider === provider ||
            AUTH_PHASE.some((p) => String(t.phase ?? '').toUpperCase().includes(p)) ||
            /login|auth|verif|konto|account|kod|code|2fa|email|session|captcha|robot/i.test(String(t.phase ?? '')),
          );
          let requeued = 0;
          if (targets.length > 0) {
            const upd = await prisma.applyTask.updateMany({
              where: { id: { in: targets.map((t) => t.id) } },
              data: { status: ApplyTaskStatus.QUEUED, phase: 'SESSION_IMPORTED_RETRY', next_attempt_at: new Date(), lease_until: null, worker_id: null, last_error: null },
            }).catch(() => ({ count: 0 }));
            requeued = upd.count;
            // Also flip the underlying jobs back to APPROVED so the legacy queue serves them too.
            const jobIds = await prisma.applyTask.findMany({ where: { id: { in: targets.map((t) => t.id) } }, select: { job_id: true } });
            await prisma.job.updateMany({
              where: { id: { in: jobIds.map((j) => j.job_id) }, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
              data: { status: 'APPROVED', last_error: null, next_retry_at: null },
            }).catch(() => {});
          }
          return NextResponse.json({ success: true, saved, provider, requeued });
        }
        return NextResponse.json({ success: false, error: 'Inga giltiga cookies i det du klistrade in. Exportera igen från Cookie-Editor (JSON) medan du är inloggad.' });
      }
      if (body.action === 'finish') {
        if (!body.connectUrl) return NextResponse.json({ success: false, error: 'Missing connectUrl' }, { status: 400 });
        const cookies = await harvestSessionCookies(body.connectUrl);
        const saved = await saveApplySession(user.id, provider, cookies);
        if (body.sessionId) await releaseBrowserSession(body.sessionId);
        return NextResponse.json({ success: saved > 0, saved, provider, error: saved > 0 ? undefined : 'Inga cookies hittades — var du inloggad?' });
      }
      // default: start
      const { liveViewUrl, connectUrl, sessionId } = await connectBrowser(user, provider);
      return NextResponse.json({ success: true, liveViewUrl, connectUrl, sessionId, provider });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'login flow failed';
    if (isBrowserbaseQuotaError(error)) {
      return NextResponse.json({
        success: false,
        quotaExhausted: true,
        fallback: 'local',
        error: message,
      });
    }
    return NextResponse.json({ success: false, error: message }, { status: message === 'UNAUTHENTICATED' ? 401 : 500 });
  }
}
