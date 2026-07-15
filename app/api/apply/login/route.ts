import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { saveApplySession, listApplySessions, normalizeImportedCookies } from '@/lib/apply-session';
import { prisma } from '@/lib/db';
import { ApplyTaskStatus, resumeParentAutopilotRuns } from '@/lib/apply/run';
import {
  BrowserProfileBusyError,
  finishLocalLoginBrowser,
  localLoginBrowserStatus,
  startLocalLoginBrowser,
} from '@/lib/local-browser-login';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/** Which portals the user already has a live session for. */
export async function GET() {
  return withUser(async (user) => NextResponse.json({
    success: true,
    sessions: await listApplySessions(user.id),
    loginBrowser: localLoginBrowserStatus(user.id),
  }));
}

async function resumeAuthTasks(userId: string, provider: string) {
  const authPhase = /login|auth|verif|konto|account|kod|code|2fa|mfa|email|session|captcha|robot/i;
  const stuck = await prisma.applyTask.findMany({
    where: {
      user_id: userId,
      status: { in: [ApplyTaskStatus.BLOCKED_HUMAN, ApplyTaskStatus.FAILED] },
    },
    select: { id: true, phase: true, provider: true, job_id: true, apply_run_id: true },
  });
  const targets = stuck.filter((task) =>
    task.provider?.toLowerCase() === provider.toLowerCase()
    || authPhase.test(String(task.phase ?? '')),
  );
  if (targets.length === 0) return 0;
  const updated = await prisma.applyTask.updateMany({
    where: { id: { in: targets.map((task) => task.id) } },
    data: {
      status: ApplyTaskStatus.QUEUED,
      phase: 'LOCAL_SESSION_CONNECTED_RETRY',
      attempt_count: 0,
      attempt_phase: null,
      phase_attempt_count: 0,
      phase_started_at: null,
      phase_deadline_at: null,
      next_attempt_at: new Date(),
      lease_until: null,
      worker_id: null,
      last_error: null,
    },
  });
  await resumeParentAutopilotRuns(targets.map((task) => task.apply_run_id));
  await prisma.job.updateMany({
    where: {
      id: { in: targets.map((task) => task.job_id) },
      status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED', 'SUBMIT_UNVERIFIED'] },
    },
    data: { status: 'APPROVED', last_error: null, next_retry_at: null },
  });
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { preferences_json: true } });
  if (user) {
    const preferences = parsePreferences(user.preferences_json);
    const needed = preferences.apply_session_needed.filter((name) => name.toLowerCase() !== provider.toLowerCase());
    await prisma.user.update({
      where: { id: userId },
      data: { preferences_json: JSON.stringify(sanitizePreferences({ apply_session_needed: needed }, preferences)) },
    });
  }
  return updated.count;
}

/** Open/close the user's real local Stagehand profile or import cookies. */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({})) as {
    action?: string;
    provider?: string;
    loginUrl?: string;
    sessionId?: string;
    cookies?: unknown;
  };
  const provider = (body.provider ?? 'Generic').trim();
  try {
    return await withUser(async (user) => {
      if (body.action === 'import') {
        const cookies = normalizeImportedCookies(body.cookies);
        const saved = await saveApplySession(user.id, provider, cookies);
        if (saved > 0) {
          const requeued = await resumeAuthTasks(user.id, provider);
          return NextResponse.json({ success: true, saved, provider, requeued });
        }
        return NextResponse.json({ success: false, error: 'Inga giltiga cookies i det du klistrade in. Exportera igen från Cookie-Editor (JSON) medan du är inloggad.' });
      }
      if (body.action === 'finish') {
        const closed = await finishLocalLoginBrowser(user.id, body.sessionId);
        const requeued = await resumeAuthTasks(user.id, provider);
        return NextResponse.json({ success: true, closed, provider, requeued });
      }
      const session = await startLocalLoginBrowser({ userId: user.id, provider, loginUrl: body.loginUrl });
      return NextResponse.json({ success: true, ...session, provider, local: true });
    });
  } catch (error) {
    if (error instanceof BrowserProfileBusyError) {
      return NextResponse.json({
        success: false,
        error: 'Browserprofilen används av workern. Pausa uppdraget eller försök igen när det aktuella jobbet är klart.',
        retryAt: error.retryAt,
      }, { status: 409 });
    }
    const message = error instanceof Error ? error.message : 'Den lokala loginbrowsern kunde inte starta';
    return NextResponse.json({ success: false, error: message }, { status: message === 'UNAUTHENTICATED' ? 401 : 500 });
  }
}
