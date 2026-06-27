import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { claimSubmit } from '@/lib/apply/submission';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Authorize the worker to click submit. Writes the IN_FLIGHT marker BEFORE the
 * worker performs the external action — and only if the human resolved the
 * CONFIRM_SUBMIT waitpoint. The worker clicks only when ok:true.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }

  // Scope the IN_FLIGHT marker to the job's owner so it isn't orphaned.
  const result = await withJobOwner(body.jobKey, () => claimSubmit(body.jobKey!, 'BROWSER_ASSISTED'));
  if (result === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });

  return NextResponse.json({ success: true, ...result });
}
