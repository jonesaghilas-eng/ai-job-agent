import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { confirmSubmittedWithGrant, type SubmissionEvidenceInput } from '@/lib/apply/submission';
import { refreshApplyRunCounts } from '@/lib/apply/run';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Complete a previously consumed FINAL_SUBMIT grant. Missing authorization or
 * insufficient host evidence is a conflict and parks the task as unverified.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  type SubmittedBody = {
    jobKey?: string;
    intentId?: string;
    grantToken?: string;
    externalRef?: string;
    evidence?: SubmissionEvidenceInput[];
  };
  let body: SubmittedBody;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid body');
    body = parsed as SubmittedBody;
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (typeof body.jobKey !== 'string' || !body.jobKey.trim() || body.jobKey.length > 160) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }
  body.jobKey = body.jobKey.trim();
  if (body.evidence !== undefined && !Array.isArray(body.evidence)) {
    return NextResponse.json({ success: false, error: 'evidence must be an array' }, { status: 400 });
  }
  if (body.evidence && (
    body.evidence.length > 12
    || body.evidence.some((item) => !item || typeof item !== 'object' || Array.isArray(item))
  )) {
    return NextResponse.json({ success: false, error: 'Invalid evidence entries' }, { status: 400 });
  }
  if (body.grantToken !== undefined && (typeof body.grantToken !== 'string' || body.grantToken.length > 512)) {
    return NextResponse.json({ success: false, error: 'Invalid grantToken' }, { status: 400 });
  }
  if (body.intentId !== undefined && (typeof body.intentId !== 'string' || body.intentId.length > 160)) {
    return NextResponse.json({ success: false, error: 'Invalid intentId' }, { status: 400 });
  }
  if (body.externalRef !== undefined && (typeof body.externalRef !== 'string' || body.externalRef.length > 2048)) {
    return NextResponse.json({ success: false, error: 'Invalid externalRef' }, { status: 400 });
  }
  const malformedEvidence = body.evidence?.some((item) => (
    ['source', 'type', 'strength', 'hash', 'correlationKey', 'value'].some((key) => {
      const value = item[key as keyof SubmissionEvidenceInput];
      return value !== undefined && (typeof value !== 'string' || value.length > (key === 'value' ? 512 : 180));
    })
  ));
  if (malformedEvidence) {
    return NextResponse.json({ success: false, error: 'Invalid evidence entries' }, { status: 400 });
  }

  let out: Awaited<ReturnType<typeof confirmSubmittedWithGrant>> | null;
  try {
    out = await withJobOwner(body.jobKey, async () => {
      return confirmSubmittedWithGrant({
        jobKey: body.jobKey!,
        intentId: body.intentId,
        grantToken: body.grantToken,
        externalRef: body.externalRef,
        evidence: body.evidence,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to confirm submission';
    logger.error('worker/submitted failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
  if (out === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });

  await Promise.all(out.applyRunIds.map((runId) => refreshApplyRunCounts(runId))).catch((error) => {
    logger.error('worker/submitted count projection refresh failed:', { error: error instanceof Error ? error.message : String(error) });
  });
  if (!out.ok) {
    return NextResponse.json(
      {
        success: false,
        ok: false,
        error: out.reason,
        intentStatus: out.intent?.status ?? 'SUBMIT_UNVERIFIED',
      },
      { status: 409 },
    );
  }

  return NextResponse.json({
    success: true,
    ok: true,
    intentId: out.intent.id,
    evidence: out.evidence,
  });
}
