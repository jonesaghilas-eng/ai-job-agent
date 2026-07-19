import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { getAllApplySessionCookies } from '@/lib/apply-session';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Hand the worker the job owner's stored session cookies for a portal so it can
 * apply as the real, logged-in candidate (natural cookies, no password automation).
 */
export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const url = new URL(req.url);
  const jobKey = url.searchParams.get('jobKey');
  if (!jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });

  try {
    // Return ALL of the owner's stored session cookies — the worker injects them and
    // the browser applies only the ones whose domain matches the job's site.
    const cookies = await withJobOwner(jobKey, (userId) => getAllApplySessionCookies(userId));
    return NextResponse.json({ success: true, cookies: cookies ?? [] });
  } catch (e) {
    logger.error('worker/apply-session failed:', { error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ success: true, cookies: [] });
  }
}
