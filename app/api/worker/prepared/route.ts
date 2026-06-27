import { NextResponse } from 'next/server';
import { setOperator } from '@/lib/tenant';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { openWaitpoint, WaitpointKind } from '@/lib/waitpoint';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The worker has filled the form and is parked on it. Open a CONFIRM_SUBMIT
 * waitpoint (which notifies the human) — the §A.2 hard boundary means nothing is
 * submitted until the human resolves this. 24h expiry.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator(); // trusted worker: operate across users (unscoped)

  let body: { jobKey?: string; applyUrl?: string; summary?: string; filled?: { label: string; value: string }[] };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }

  const wp = await openWaitpoint({
    jobKey: body.jobKey,
    kind: WaitpointKind.CONFIRM_SUBMIT,
    prompt: {
      summary: body.summary ?? 'An application is filled and ready to submit. Review and confirm.',
      applyUrl: body.applyUrl ?? null,
      filled: body.filled ?? [],
    },
    expiresInMs: 24 * 60 * 60 * 1000,
  });

  return NextResponse.json({ success: true, waitpointId: wp.id });
}
