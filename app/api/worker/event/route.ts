import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { recordEvent, JobEventType } from '@/lib/events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Granular browser-worker progress for the live visualizer: the worker posts a
 * step ("Öppnade webbläsaren", "Fyllde 6 av 8 fält", "Laddade upp CV", …) at each
 * stage so the user sees exactly what the agent is doing in the real browser.
 * Best-effort — telemetry must never block the worker, so failures just 200.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; step?: string; detail?: string; level?: string; data?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey || !body.step) {
    return NextResponse.json({ success: false, error: 'Missing jobKey or step' }, { status: 400 });
  }
  // Optional structured payload (e.g. Slutrapport Q&A answers), size-capped.
  const data = body.data && typeof body.data === 'object' && JSON.stringify(body.data).length <= 20_000 ? body.data : undefined;

  try {
    await withJobOwner(body.jobKey, () =>
      recordEvent({
        jobKey: body.jobKey!,
        type: body.level === 'error' ? JobEventType.ERROR : JobEventType.WORKER_STEP,
        payload: { step: body.step, detail: body.detail ?? null, ...(data ? { data } : {}) },
        source: 'worker',
      }),
    );
  } catch (e) {
    console.error('worker/event failed:', e instanceof Error ? e.message : e);
  }
  return NextResponse.json({ success: true });
}
