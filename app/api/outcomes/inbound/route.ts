import { NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { classifyOutcome, recordOutcome } from '@/lib/outcome';
import { prisma } from '@/lib/db';
import { runAsOperator, runWithTenant } from '@/lib/tenant';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Constant-time secret comparison (avoids timing side-channels on the token). */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Inbound reply webhook seam. An email-reply provider (Resend inbound, Postmark,
 * etc.) or an ATS-status poller POSTs `{ jobKey, text }`; we classify the text
 * into interview | rejection and record it. Unknown text records nothing.
 *
 * Protected by a shared secret when `INBOUND_SECRET` is set (Bearer or
 * `?secret=`), so the public endpoint can't be used to forge outcomes.
 */
export async function POST(req: Request) {
  const secret = process.env.INBOUND_SECRET;
  if (secret) {
    const auth = req.headers.get('authorization');
    const qs = new URL(req.url).searchParams.get('secret');
    const provided = auth?.replace(/^Bearer\s+/i, '') ?? qs;
    if (!provided || !safeEqual(provided, secret)) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }
  }

  let body: { jobKey?: string; text?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey || typeof body.text !== 'string') {
    return NextResponse.json({ success: false, error: 'Require jobKey and text' }, { status: 400 });
  }

  const outcome = classifyOutcome(body.text);
  if (outcome === 'unknown') {
    return NextResponse.json({ success: true, classified: 'unknown', recorded: false });
  }

  try {
    // Webhook has no user session: resolve the job's owner, then record the
    // outcome scoped to that user so the event is correctly attributed.
    const owner = await runAsOperator(
      async () => await prisma.job.findUnique({ where: { id: body.jobKey! }, select: { user_id: true } }),
    );
    if (!owner) {
      return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
    }
    const result = await runWithTenant(owner.user_id, () =>
      recordOutcome({
        jobKey: body.jobKey!,
        outcome,
        source: 'inbound',
        detail: body.text!.slice(0, 500),
      }),
    );
    return NextResponse.json({ success: true, classified: outcome, ...result });
  } catch (error) {
    logger.error('Inbound outcome failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: 'Failed to record outcome' }, { status: 500 });
  }
}
