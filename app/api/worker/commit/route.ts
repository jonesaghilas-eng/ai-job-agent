import { NextResponse } from 'next/server';
import { setOperator } from '@/lib/tenant';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { hasResolvedWaitpoint, WaitpointKind } from '@/lib/waitpoint';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Has the human confirmed (resolved the CONFIRM_SUBMIT waitpoint)? Worker polls this. */
export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator(); // trusted worker: operate across users (unscoped)

  const jobKey = new URL(req.url).searchParams.get('jobKey');
  if (!jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });

  const committed = await hasResolvedWaitpoint(jobKey, WaitpointKind.CONFIRM_SUBMIT);
  return NextResponse.json({ success: true, committed });
}
