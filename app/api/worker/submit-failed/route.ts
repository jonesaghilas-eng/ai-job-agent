import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { submissionKey } from '@/lib/apply/submission';
import { recordEvent, JobEventType } from '@/lib/events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; reason?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });

  const out = await withJobOwner(body.jobKey, async () => {
    await prisma.submissionIntent.updateMany({
      where: { idempotency_key: submissionKey(body.jobKey!), status: { in: ['IN_FLIGHT', 'RECOVERING'] } },
      data: { status: 'FAILED', last_error: body.reason ?? 'submit_failed' },
    });
    await recordEvent({
      jobKey: body.jobKey!,
      type: JobEventType.WORKER_STEP,
      payload: { step: 'Submit kunde inte slutföras', detail: body.reason ?? 'submit_failed' },
      source: 'worker',
    });
  });

  if (out === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
  return NextResponse.json({ success: true });
}
