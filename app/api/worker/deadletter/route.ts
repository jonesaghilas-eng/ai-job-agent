import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { recordEvent, JobEventType } from '@/lib/events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The worker tried hard (retries/fallbacks) and still couldn't finish a job. It
 * records a DeadLetter with full diagnostics (url, step it died on, fill stats,
 * the error) so the failure is never silently lost — it's a patch queue: inspect
 * the rows, fix the worker, retry. Also surfaces an ERROR in the live feed.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; step?: string; error?: string; diagnostics?: Record<string, unknown> };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey || !body.error) {
    return NextResponse.json({ success: false, error: 'Missing jobKey or error' }, { status: 400 });
  }

  try {
    await withJobOwner(body.jobKey, async () => {
      await prisma.deadLetter.create({
        data: {
          task_type: 'BROWSER_APPLY',
          payload: { jobKey: body.jobKey, step: body.step ?? null, ...(body.diagnostics ?? {}) },
          attempts: 1,
          last_error: body.error ?? null,
        },
      });
      await recordEvent({
        jobKey: body.jobKey!,
        type: JobEventType.ERROR,
        payload: { step: body.step ?? 'apply', detail: body.error },
        source: 'worker',
      });
    });
  } catch (e) {
    console.error('worker/deadletter failed:', e instanceof Error ? e.message : e);
    return NextResponse.json({ success: false, error: 'failed to record' }, { status: 500 });
  }
  return NextResponse.json({ success: true });
}
