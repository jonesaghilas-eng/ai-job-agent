import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { browserStatus, checkBrowserHealth, connectBrowser, isBrowserbaseQuotaError } from '@/lib/browser';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/** Is the apply-browser available (operator key) and has this user connected it? */
export async function GET() {
  return withUser(async (user) => NextResponse.json({ success: true, ...browserStatus(user) }));
}

/** Start a one-time sign-in: returns a live-view URL to log in (LinkedIn, etc.). */
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({})) as { provider?: string };
    return await withUser(async (user) => {
      const { liveViewUrl } = await connectBrowser(user, body.provider);
      return NextResponse.json({ success: true, liveViewUrl });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not start the browser session';
    if (isBrowserbaseQuotaError(error)) {
      return NextResponse.json({
        success: false,
        quotaExhausted: true,
        fallback: 'local',
        error: message,
      });
    }
    const status = /not enabled/.test(message) ? 400 : 502;
    if (status === 502) console.error('browser connect failed:', error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}

/** Check whether the persistent apply-browser is still logged in on key providers. */
export async function PUT() {
  try {
    return await withUser(async (user) => {
      const status = await checkBrowserHealth(user);
      return NextResponse.json({ success: true, ...status });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not check browser sessions';
    if (isBrowserbaseQuotaError(error)) {
      return NextResponse.json({
        success: false,
        quotaExhausted: true,
        fallback: 'local',
        error: message,
      });
    }
    const status = /not enabled|Connect the apply-browser/.test(message) ? 400 : 502;
    if (status === 502) console.error('browser health check failed:', error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
