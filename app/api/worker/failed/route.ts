import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { recordEvent, JobEventType } from '@/lib/events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The worker couldn't process a job (page wouldn't load, no form, no submit
 * button). Record a worker ERROR event so the queue stops handing the same job
 * back every cycle. A human can still apply manually from the job's link.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; reason?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }

  // Scope the event to the job's owner so it isn't orphaned (user_id='').
  const out = await withJobOwner(body.jobKey, () =>
    recordEvent({
      jobKey: body.jobKey!,
      type: JobEventType.ERROR,
      payload: { stage: 'worker', reason: body.reason ?? 'unknown' },
      source: 'worker',
    }),
  );
  if (out === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });

  return NextResponse.json({ success: true });
}
