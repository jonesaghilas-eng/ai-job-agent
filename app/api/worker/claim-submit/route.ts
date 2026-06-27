import { NextResponse } from 'next/server';
import { setOperator } from '@/lib/tenant';
import { checkWorkerAuth } from '@/lib/worker-auth';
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
  setOperator(); // trusted worker: operate across users (unscoped)

  let body: { jobKey?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }

  const result = await claimSubmit(body.jobKey, 'BROWSER_ASSISTED');
  return NextResponse.json({ success: true, ...result });
}
