import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { openWaitpoint, WaitpointKind, type WaitpointKind as WaitpointKindValue } from '@/lib/waitpoint';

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

  let body: {
    jobKey?: string;
    applyUrl?: string;
    summary?: string;
    filled?: { label: string; value: string }[];
    missing?: { label: string; name?: string; reason: string; required?: boolean }[];
    provider?: string | null;
    liveViewUrl?: string | null;
    browserSessionId?: string | null;
    stageReport?: {
      step: number;
      url: string;
      provider: string;
      pageKind: string;
      fields: number;
      uploads: number;
      missing: number;
    }[];
    kind?: WaitpointKindValue;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }
  const kind = body.kind && Object.values(WaitpointKind).includes(body.kind) ? body.kind : WaitpointKind.CONFIRM_SUBMIT;

  // Scope the waitpoint to the job's owner so it isn't orphaned (user_id='').
  const wp = await withJobOwner(body.jobKey, () =>
    openWaitpoint({
      jobKey: body.jobKey!,
      kind,
      prompt: {
        summary: body.summary ?? 'An application is filled and ready to submit. Review and confirm.',
        applyUrl: body.applyUrl ?? null,
        filled: body.filled ?? [],
        missing: body.missing ?? [],
        provider: body.provider ?? null,
        liveViewUrl: body.liveViewUrl ?? null,
        browserSessionId: body.browserSessionId ?? null,
        stageReport: body.stageReport ?? [],
      },
      expiresInMs: 24 * 60 * 60 * 1000,
    }),
  );
  if (wp === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });

  return NextResponse.json({ success: true, waitpointId: wp.id });
}
