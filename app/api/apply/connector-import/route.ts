import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { setOperator, runAsOperator } from '@/lib/tenant';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { saveApplySession, normalizeImportedCookies } from '@/lib/apply-session';
import { ApplyTaskStatus } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Session push from the browser extension (no user session cookie — authenticated
 * by the per-user connector token). The extension sends the logged-in cookies for
 * the site the user is on; we store them and requeue that user's login-walled jobs.
 * CORS-open so the extension can call it from any tab.
 */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({})) as { token?: string; provider?: string; cookies?: unknown };
  const token = (body.token ?? '').trim();
  if (!token.startsWith('nxc_')) {
    return NextResponse.json({ success: false, error: 'Missing/invalid token' }, { status: 401, headers: CORS });
  }
  const provider = (body.provider ?? 'Imported').trim().slice(0, 40) || 'Imported';
  const cookies = normalizeImportedCookies(body.cookies);
  if (cookies.length === 0) {
    return NextResponse.json({ success: false, error: 'Inga cookies — är du inloggad på sidan?' }, { status: 400, headers: CORS });
  }

  setOperator();
  const result = await runAsOperator(async () => {
    const users = await prisma.user.findMany({ select: { id: true, preferences_json: true } });
    const user = users.find((u) => parsePreferences(u.preferences_json).apply_connector_token === token);
    if (!user) return { ok: false };

    const saved = await saveApplySession(user.id, provider, cookies);
    // She just connected a session — clear the "needs session" markers and let those
    // parked portal jobs try again (they re-mark only if still walled).
    const prefs = parsePreferences(user.preferences_json);
    if (prefs.apply_session_needed.length > 0) {
      await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(sanitizePreferences({ apply_session_needed: [] }, prefs)) } });
    }
    const AUTH = /login|auth|verif|konto|account|kod|code|2fa|email|robot|captcha|session/i;
    const stuck = await prisma.applyTask.findMany({
      where: { user_id: user.id, status: { in: [ApplyTaskStatus.BLOCKED_HUMAN, ApplyTaskStatus.FAILED, ApplyTaskStatus.SUBMIT_UNVERIFIED] } },
      select: { id: true, phase: true, job_id: true, provider: true },
    });
    const targets = stuck.filter((t) => AUTH.test(String(t.phase ?? '')) || t.provider === provider);
    let requeued = 0;
    if (targets.length > 0) {
      const upd = await prisma.applyTask.updateMany({
        where: { id: { in: targets.map((t) => t.id) } },
        data: { status: ApplyTaskStatus.QUEUED, phase: 'CONNECTOR_SESSION_RETRY', attempt_count: 0, next_attempt_at: new Date(), lease_until: null, worker_id: null, last_error: null },
      }).catch(() => ({ count: 0 }));
      requeued = upd.count;
      await prisma.job.updateMany({
        where: { id: { in: targets.map((t) => t.job_id) }, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
        data: { status: 'APPROVED', last_error: null, next_retry_at: null },
      }).catch(() => {});
    }
    return { ok: true, saved, requeued };
  });

  if (!result.ok) return NextResponse.json({ success: false, error: 'Token matchade inget konto' }, { status: 401, headers: CORS });
  return NextResponse.json({ success: true, saved: result.saved, requeued: result.requeued, provider }, { headers: CORS });
}
