import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { recordEvent, JobEventType } from '@/lib/events';
import { refreshApplyRunCounts } from '@/lib/apply/run';
import { confirmSubmittedWithGrant, type SubmissionEvidenceInput } from '@/lib/apply/submission';
import { notifyWorkerEvent } from '@/lib/notify';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: {
    jobKey?: string;
    intentId?: string;
    grantToken?: string;
    externalRef?: string;
    reason?: string;
    evidence?: SubmissionEvidenceInput[];
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (typeof body.jobKey !== 'string' || !body.jobKey.trim() || body.jobKey.length > 160) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }
  if (body.intentId !== undefined && (typeof body.intentId !== 'string' || body.intentId.length > 160)) {
    return NextResponse.json({ success: false, error: 'Invalid intentId' }, { status: 400 });
  }
  if (body.grantToken !== undefined && (typeof body.grantToken !== 'string' || body.grantToken.length > 512)) {
    return NextResponse.json({ success: false, error: 'Invalid grantToken' }, { status: 400 });
  }
  if (body.externalRef !== undefined && (typeof body.externalRef !== 'string' || body.externalRef.length > 2048)) {
    return NextResponse.json({ success: false, error: 'Invalid externalRef' }, { status: 400 });
  }
  if (body.evidence !== undefined && (!Array.isArray(body.evidence) || body.evidence.length > 12)) {
    return NextResponse.json({ success: false, error: 'Invalid evidence entries' }, { status: 400 });
  }
  body.jobKey = body.jobKey.trim();

  const out = await withJobOwner(body.jobKey, async (userId) => {
    const result = await confirmSubmittedWithGrant({
      jobKey: body.jobKey!,
      intentId: body.intentId,
      grantToken: body.grantToken,
      externalRef: body.externalRef,
      evidence: body.evidence,
    });
    await Promise.all(result.applyRunIds.map((runId) => refreshApplyRunCounts(runId)));
    const job = await prisma.job.findUnique({
      where: { id: body.jobKey! },
      select: { title: true, company: true },
    });

    await recordEvent({
      jobKey: body.jobKey!,
      type: JobEventType.WORKER_STEP,
      payload: {
        step: 'Submit klickad men inte verifierad',
        detail: body.reason ?? 'Ingen bekräftelsesida eller bekräftelsetext hittades.',
        externalRef: body.externalRef ?? null,
      },
      source: 'worker',
    });
    await notifyWorkerEvent({
      userId,
      kind: 'unverified',
      title: job?.title,
      company: job?.company,
      detail: body.reason,
    });
    return result;
  });

  if (out === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
  return NextResponse.json({
    success: true,
    status: out.ok ? 'VERIFIED' : 'SUBMIT_UNVERIFIED',
    reason: out.ok ? undefined : out.reason,
  });
}
