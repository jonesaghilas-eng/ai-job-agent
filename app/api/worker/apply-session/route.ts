import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { getApplySession } from '@/lib/apply-session';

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
  const provider = url.searchParams.get('provider') || 'Generic';
  if (!jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });

  try {
    const cookies = await withJobOwner(jobKey, (userId) => getApplySession(userId, provider));
    return NextResponse.json({ success: true, cookies: cookies ?? [] });
  } catch (e) {
    console.error('worker/apply-session failed:', e instanceof Error ? e.message : e);
    return NextResponse.json({ success: true, cookies: [] });
  }
}
