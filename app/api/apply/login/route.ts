import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { connectBrowser, harvestSessionCookies, isBrowserbaseQuotaError, releaseBrowserSession } from '@/lib/browser';
import { saveApplySession, listApplySessions } from '@/lib/apply-session';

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
  const body = await req.json().catch(() => ({})) as { action?: string; provider?: string; connectUrl?: string; sessionId?: string };
  const provider = (body.provider ?? 'Generic').trim();
  try {
    return await withUser(async (user) => {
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
