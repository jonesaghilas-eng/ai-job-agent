import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { claimSubmit } from '@/lib/apply/submission';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Atomically create the intent, reserve the user's Stockholm-day quota slot and
 * consume a one-use FINAL_SUBMIT grant before the browser may click.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  type ClaimBody = {
    jobKey?: string;
    auto?: boolean;
    taskId?: string;
    attempt?: number;
    workerId?: string;
    leaseToken?: string;
    browserFence?: string;
    browserLeaseGeneration?: number;
    cancelEpoch?: number;
    policyHash?: string;
    factHash?: string;
    documentHash?: string;
    origin?: string;
  };
  let body: ClaimBody;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid body');
    body = parsed as ClaimBody;
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (typeof body.jobKey !== 'string' || !body.jobKey.trim() || body.jobKey.length > 160) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }
  body.jobKey = body.jobKey.trim();
  if (body.auto !== undefined && typeof body.auto !== 'boolean') {
    return NextResponse.json({ success: false, error: 'Invalid auto flag' }, { status: 400 });
  }

  if (body.attempt !== undefined && (!Number.isSafeInteger(body.attempt) || body.attempt < 0)) {
    return NextResponse.json({ success: false, error: 'Invalid attempt' }, { status: 400 });
  }
  if (body.cancelEpoch !== undefined && (!Number.isSafeInteger(body.cancelEpoch) || body.cancelEpoch < 0)) {
    return NextResponse.json({ success: false, error: 'Invalid cancelEpoch' }, { status: 400 });
  }
  if (!Number.isSafeInteger(body.browserLeaseGeneration) || Number(body.browserLeaseGeneration) < 1) {
    return NextResponse.json({ success: false, error: 'Invalid browserLeaseGeneration' }, { status: 400 });
  }
  const boundedStrings: Array<[string, unknown, number]> = [
    ['taskId', body.taskId, 160],
    ['workerId', body.workerId, 160],
    ['leaseToken', body.leaseToken, 512],
    ['browserFence', body.browserFence, 256],
    ['policyHash', body.policyHash, 160],
    ['factHash', body.factHash, 160],
    ['documentHash', body.documentHash, 160],
    ['origin', body.origin, 2048],
  ];
  const malformedField = boundedStrings.find(([, value, max]) => (
    value !== undefined && (typeof value !== 'string' || value.length > max)
  ));
  if (malformedField) {
    return NextResponse.json({ success: false, error: `Invalid ${malformedField[0]}` }, { status: 400 });
  }

  // Scope the grant, intent and quota reservation to the job's owner. The core
  // recomputes policy/fact/document snapshots and rejects caller mismatches.
  const result = await withJobOwner(body.jobKey, async (userId) => {
    return claimSubmit(body.jobKey!, body.auto ? 'API_AUTO' : 'BROWSER_ASSISTED', {
      userId,
      taskId: body.taskId,
      attempt: body.attempt,
      workerId: body.workerId,
      leaseToken: body.leaseToken,
      browserFence: body.browserFence,
      browserLeaseGeneration: body.browserLeaseGeneration,
      cancelEpoch: body.cancelEpoch,
      policyHash: body.policyHash,
      factHash: body.factHash,
      documentHash: body.documentHash,
      origin: body.origin,
    });
  });
  if (result === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });

  if (!result.ok) return NextResponse.json({ success: true, ok: false, reason: result.reason });
  return NextResponse.json({
    success: true,
    ok: true,
    intentId: result.intentId,
    grant: result.grant,
  });
}
