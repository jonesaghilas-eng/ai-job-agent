import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { browserStatus, connectBrowser } from '@/lib/browser';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Is the apply-browser available (operator key) and has this user connected it? */
export async function GET() {
  return withUser(async (user) => NextResponse.json({ success: true, ...browserStatus(user) }));
}

/** Start a one-time sign-in: returns a live-view URL to log in (LinkedIn, etc.). */
export async function POST() {
  try {
    return await withUser(async (user) => {
      const { liveViewUrl } = await connectBrowser(user);
      return NextResponse.json({ success: true, liveViewUrl });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not start the browser session';
    const status = /not enabled/.test(message) ? 400 : 502;
    if (status === 502) console.error('browser connect failed:', error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
