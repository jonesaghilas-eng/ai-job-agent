import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { markSubmissionNeedsInboxVerification } from '@/lib/apply/submission';
import { refreshApplyRunCounts } from '@/lib/apply/run';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The browser worker has dispatched a final submit and the portal responded with
 * an email-verification gate (e.g. Teamtailor `.../email_verification_needed`).
 * Park the task as a BLOCKED_HUMAN inbox-verification waitpoint and transition
 * the submission intent to SUBMIT_UNVERIFIED. The only allowed continuation is
 * a later `/api/worker/verify-email` call once the Gmail magic link is found.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: {
    jobKey?: string;
    grantToken?: string;
    intentId?: string;
    taskId?: string;
    reason?: string;
    externalRef?: string;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  if (typeof body.jobKey !== 'string' || !body.jobKey.trim() || body.jobKey.length > 160) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }
  if (body.grantToken !== undefined && (typeof body.grantToken !== 'string' || body.grantToken.length > 512)) {
    return NextResponse.json({ success: false, error: 'Invalid grantToken' }, { status: 400 });
  }
  if (body.intentId !== undefined && (typeof body.intentId !== 'string' || body.intentId.length > 160)) {
    return NextResponse.json({ success: false, error: 'Invalid intentId' }, { status: 400 });
  }
  if (body.taskId !== undefined && (typeof body.taskId !== 'string' || body.taskId.length > 160)) {
    return NextResponse.json({ success: false, error: 'Invalid taskId' }, { status: 400 });
  }
  if (body.externalRef !== undefined && (typeof body.externalRef !== 'string' || body.externalRef.length > 2048)) {
    return NextResponse.json({ success: false, error: 'Invalid externalRef' }, { status: 400 });
  }

  const result = await withJobOwner(body.jobKey, async () =>
    markSubmissionNeedsInboxVerification({
      jobKey: body.jobKey!,
      grantToken: body.grantToken,
      intentId: body.intentId,
      taskId: body.taskId,
      reason: body.reason,
      externalRef: body.externalRef,
    }),
  );
  if (result === null) {
    return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
  }
  if (!result.ok) {
    return NextResponse.json({ success: false, error: result.reason }, { status: 409 });
  }

  await Promise.all(result.applyRunIds.map((runId) => refreshApplyRunCounts(runId))).catch((error) => {
    logger.error('submit-needs-inbox-verification refresh failed:', { error: error instanceof Error ? error.message : String(error) });
  });

  return NextResponse.json({ success: true, waitpointId: result.waitpointId });
}
