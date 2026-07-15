import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { setOperator, runAsOperator } from '@/lib/tenant';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { saveApplySession, normalizeImportedCookies } from '@/lib/apply-session';
import { ApplyTaskStatus, REQUEUE_AFTER_INPUT_STATUSES, resumeParentAutopilotRuns } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Session push from the browser extension (no user session cookie — authenticated
 * by the per-user connector token). The extension sends the logged-in cookies for
 * the site the user is on; we store them and requeue that user's login-walled jobs.
 *
 * CORS is restricted to an allowlist. The extension or configured local origin
 * must supply its Origin header; preflight is rejected with 403 if the origin
 * is not in the allowlist.
 */
const LOCAL_DEV_ORIGINS = ['http://localhost:3210', 'http://127.0.0.1:3210'];
const NEXUS_LOCAL_ORIGINS = ['https://app.nexus.local', 'https://nexus.local'];

function getAllowedOrigins(): string[] {
  const origins = new Set(LOCAL_DEV_ORIGINS);
  if (process.env.NEXUS_CONNECTOR_ORIGIN) {
    origins.add(process.env.NEXUS_CONNECTOR_ORIGIN);
    if (NEXUS_LOCAL_ORIGINS.includes(process.env.NEXUS_CONNECTOR_ORIGIN)) {
      NEXUS_LOCAL_ORIGINS.forEach((o) => origins.add(o));
    }
  }
  return [...origins];
}

function matchOrigin(req: Request): string | null {
  const origin = req.headers.get('origin');
  if (!origin) return null;
  return getAllowedOrigins().includes(origin) ? origin : null;
}

function corsHeaders(origin: string) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

export function OPTIONS(req: Request) {
  const origin = matchOrigin(req);
  if (!origin) {
    return new NextResponse(null, { status: 403 });
  }
  return new NextResponse(null, { status: 204, headers: corsHeaders(origin) });
}

export async function POST(req: Request) {
  const origin = matchOrigin(req);
  if (!origin) {
    return NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 });
  }
  const headers = corsHeaders(origin);

  const body = await req.json().catch(() => ({})) as { token?: string; provider?: string; cookies?: unknown };
  const token = (body.token ?? '').trim();
  if (!token.startsWith('nxc_')) {
    return NextResponse.json({ success: false, error: 'Missing/invalid token' }, { status: 401, headers });
  }
  const provider = (body.provider ?? 'Imported').trim().slice(0, 40) || 'Imported';
  const cookies = normalizeImportedCookies(body.cookies);
  if (cookies.length === 0) {
    return NextResponse.json({ success: false, error: 'Inga cookies — är du inloggad på sidan?' }, { status: 400, headers });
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
      where: { user_id: user.id, status: { in: REQUEUE_AFTER_INPUT_STATUSES } },
      select: { id: true, phase: true, job_id: true, provider: true, apply_run_id: true },
    });
    const targets = stuck.filter((t) => AUTH.test(String(t.phase ?? '')) || t.provider === provider);
    let requeued = 0;
    if (targets.length > 0) {
      const upd = await prisma.applyTask.updateMany({
        where: { id: { in: targets.map((t) => t.id) } },
        data: { status: ApplyTaskStatus.QUEUED, phase: 'CONNECTOR_SESSION_RETRY', attempt_count: 0, attempt_phase: null, phase_attempt_count: 0, phase_started_at: null, phase_deadline_at: null, next_attempt_at: new Date(), lease_until: null, worker_id: null, last_error: null },
      }).catch(() => ({ count: 0 }));
      requeued = upd.count;
      await resumeParentAutopilotRuns([...new Set(targets.map((task) => task.apply_run_id))]);
      await prisma.job.updateMany({
        where: { id: { in: targets.map((t) => t.job_id) }, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
        data: { status: 'APPROVED', last_error: null, next_retry_at: null },
      }).catch(() => {});
    }
    return { ok: true, saved, requeued };
  });

  if (!result.ok) return NextResponse.json({ success: false, error: 'Token matchade inget konto' }, { status: 401, headers });
  return NextResponse.json({ success: true, saved: result.saved, requeued: result.requeued, provider }, { headers });
}
