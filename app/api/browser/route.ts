import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { localLoginBrowserStatus, startLocalLoginBrowser } from '@/lib/local-browser-login';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/** Compatibility endpoint for the local Stagehand-owned browser. */
export async function GET() {
  return withUser(async (user) => NextResponse.json({
    success: true,
    configured: true,
    runtime: 'local',
    loginBrowser: localLoginBrowserStatus(user.id),
  }));
}

/** Start a one-time sign-in in the tenant's persistent local profile. */
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({})) as { provider?: string; loginUrl?: string };
    return await withUser(async (user) => {
      const session = await startLocalLoginBrowser({
        userId: user.id,
        provider: body.provider?.trim() || 'Generic',
        loginUrl: body.loginUrl,
      });
      return NextResponse.json({ success: true, runtime: 'local', ...session });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not start the browser session';
    return NextResponse.json({ success: false, error: message }, { status: message === 'BROWSER_PROFILE_BUSY' ? 409 : 500 });
  }
}

/** Login state is assessed by the worker on the actual job URL. */
export async function PUT() {
  return GET();
}
