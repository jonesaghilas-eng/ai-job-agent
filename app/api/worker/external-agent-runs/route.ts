import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import {
  createExternalAgentRun,
  beginExternalAgentRun,
  startExternalAgentRun,
  markExternalAgentRunUncertain,
  heartbeatExternalAgentRun,
  completeExternalAgentRun,
  requestCancelExternalAgentRun,
  shouldCancelExternalAgentRun,
  isExternalAgentRunExpired,
} from '@/lib/apply/external-agent-run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Action =
  | 'create'
  | 'begin'
  | 'start'
  | 'mark-uncertain'
  | 'heartbeat'
  | 'complete'
  | 'cancel'
  | 'should-cancel'
  | 'is-expired';

/**
 * Worker-facing lifecycle API for external agent runs (Stagehand/Skyvern).
 * Every call is scoped by the job's owner so a worker cannot touch another
 * user's run even if it guesses the run id.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { action?: Action; jobKey?: string; runId?: string } & Record<string, unknown> = {};
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid body');
    body = parsed as typeof body;
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body.action || typeof body.action !== 'string') {
    return NextResponse.json({ success: false, error: 'Missing action' }, { status: 400 });
  }
  if (typeof body.jobKey !== 'string' || !body.jobKey.trim() || body.jobKey.length > 160) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }
  const jobKey = body.jobKey.trim();

  const result = await withJobOwner(jobKey, async (userId) => {
    switch (body.action) {
      case 'create': {
        const engine = body.engine;
        const applyTaskId = typeof body.applyTaskId === 'string' ? body.applyTaskId : '';
        const attemptKey = typeof body.attemptKey === 'string' ? body.attemptKey : '';
        const workerId = typeof body.workerId === 'string' ? body.workerId : '';
        const leaseToken = typeof body.leaseToken === 'string' ? body.leaseToken : '';
        const browserFence = typeof body.browserFence === 'string' ? body.browserFence : '';
        const policyHash = typeof body.policyHash === 'string' ? body.policyHash : '';
        const factHash = typeof body.factHash === 'string' ? body.factHash : '';
        const documentHash = typeof body.documentHash === 'string' ? body.documentHash : body.documentHash === null ? null : undefined;
        const releaseId = typeof body.releaseId === 'string' ? body.releaseId : '';
        const configHash = typeof body.configHash === 'string' ? body.configHash : '';
        const budgetReservationId = typeof body.budgetReservationId === 'string'
          ? body.budgetReservationId
          : body.budgetReservationId === null
            ? null
            : undefined;
        if ((engine !== 'playwright' && engine !== 'stagehand' && engine !== 'skyvern')
          || !applyTaskId
          || !/^[a-f0-9]{64}$/.test(attemptKey)
          || !workerId
          || !leaseToken
          || !browserFence
          || !Number.isSafeInteger(body.attempt)
          || Number(body.attempt) < 1
          || !Number.isSafeInteger(body.browserLeaseGeneration)
          || Number(body.browserLeaseGeneration) < 1
          || !Number.isSafeInteger(body.cancelEpoch)
          || Number(body.cancelEpoch) < 0
          || !/^[a-f0-9]{64}$/.test(policyHash)
          || !/^[a-f0-9]{64}$/.test(factHash)
          || (documentHash !== null && !/^[a-f0-9]{64}$/.test(documentHash ?? ''))
          || !releaseId
          || !/^[a-f0-9]{64}$/.test(configHash)
          || budgetReservationId === undefined) {
          return NextResponse.json({ success: false, error: 'Invalid external run binding' }, { status: 400 });
        }
        const budgetUsd = typeof body.budgetUsd === 'number' ? body.budgetUsd : undefined;
        const deadlineMs = typeof body.deadlineMs === 'number' ? body.deadlineMs : undefined;
        if (budgetUsd === undefined) {
          return NextResponse.json({ success: false, error: 'Missing external run budget' }, { status: 400 });
        }
        const run = await createExternalAgentRun({
          userId,
          jobKey,
          applyTaskId,
          engine,
          attemptKey,
          attempt: Number(body.attempt),
          workerId,
          leaseToken,
          browserFence,
          browserLeaseGeneration: Number(body.browserLeaseGeneration),
          cancelEpoch: Number(body.cancelEpoch),
          policyHash,
          factHash,
          documentHash: documentHash!,
          releaseId,
          configHash,
          budgetReservationId,
          budgetUsd,
          deadlineMs,
        });
        return NextResponse.json({ success: true, run: { id: run.id, status: run.status } });
      }

      case 'start': {
        const runId = body.runId;
        if (typeof runId !== 'string' || !runId.trim()) {
          return NextResponse.json({ success: false, error: 'Missing runId' }, { status: 400 });
        }
        const externalRunId = typeof body.externalRunId === 'string' ? body.externalRunId : undefined;
        const budgetUsd = typeof body.budgetUsd === 'number' ? body.budgetUsd : undefined;
        const deadlineMs = typeof body.deadlineMs === 'number' ? body.deadlineMs : undefined;
        const run = await startExternalAgentRun(runId, { userId, externalRunId, budgetUsd, deadlineMs });
        if (!run) return NextResponse.json({ success: false, error: 'Run not found or not startable' }, { status: 409 });
        return NextResponse.json({ success: true, run: { id: run.id, status: run.status } });
      }

      case 'begin': {
        const runId = body.runId;
        if (typeof runId !== 'string' || !runId.trim()) {
          return NextResponse.json({ success: false, error: 'Missing runId' }, { status: 400 });
        }
        const run = await beginExternalAgentRun(runId, userId);
        if (!run) return NextResponse.json({ success: false, error: 'Run not found or not startable' }, { status: 409 });
        return NextResponse.json({ success: true, run: { id: run.id, status: run.status } });
      }

      case 'mark-uncertain': {
        const runId = body.runId;
        if (typeof runId !== 'string' || !runId.trim()) {
          return NextResponse.json({ success: false, error: 'Missing runId' }, { status: 400 });
        }
        const status = body.status;
        const error = typeof body.error === 'string' ? body.error : '';
        if ((status !== 'CREATE_UNCERTAIN' && status !== 'UNKNOWN_EXTERNAL_STATE') || !error) {
          return NextResponse.json({ success: false, error: 'Invalid uncertain run status' }, { status: 400 });
        }
        const run = await markExternalAgentRunUncertain(runId, status, error, userId);
        if (!run) return NextResponse.json({ success: false, error: 'Run not found or already terminal' }, { status: 409 });
        return NextResponse.json({ success: true, run: { id: run.id, status: run.status } });
      }

      case 'heartbeat': {
        const runId = body.runId;
        if (typeof runId !== 'string' || !runId.trim()) {
          return NextResponse.json({ success: false, error: 'Missing runId' }, { status: 400 });
        }
        const costUsd = typeof body.costUsd === 'number' ? body.costUsd : 0;
        const run = await heartbeatExternalAgentRun(runId, costUsd, new Date(), userId);
        if (!run) return NextResponse.json({ success: false, error: 'Run not found' }, { status: 409 });
        return NextResponse.json({ success: true, run: { id: run.id, status: run.status } });
      }

      case 'complete': {
        const runId = body.runId;
        if (typeof runId !== 'string' || !runId.trim()) {
          return NextResponse.json({ success: false, error: 'Missing runId' }, { status: 400 });
        }
        const status = body.status;
        if (status !== 'COMPLETED' && status !== 'FAILED' && status !== 'CANCELLED') {
          return NextResponse.json({ success: false, error: 'Invalid status' }, { status: 400 });
        }
        const result = body.result ?? undefined;
        const error = typeof body.error === 'string' ? body.error : undefined;
        const run = await completeExternalAgentRun(runId, status, result, error, userId);
        if (!run) return NextResponse.json({ success: false, error: 'Run not found or already terminal' }, { status: 409 });
        return NextResponse.json({ success: true, run: { id: run.id, status: run.status } });
      }

      case 'cancel': {
        const runId = body.runId;
        if (typeof runId !== 'string' || !runId.trim()) {
          return NextResponse.json({ success: false, error: 'Missing runId' }, { status: 400 });
        }
        const run = await requestCancelExternalAgentRun(runId, userId);
        if (!run) return NextResponse.json({ success: false, error: 'Run not found' }, { status: 409 });
        return NextResponse.json({ success: true, run: { id: run.id, status: run.status } });
      }

      case 'should-cancel': {
        const runId = body.runId;
        if (typeof runId !== 'string' || !runId.trim()) {
          return NextResponse.json({ success: false, error: 'Missing runId' }, { status: 400 });
        }
        const shouldCancel = await shouldCancelExternalAgentRun(runId, userId);
        return NextResponse.json({ success: true, shouldCancel });
      }

      case 'is-expired': {
        const runId = body.runId;
        if (typeof runId !== 'string' || !runId.trim()) {
          return NextResponse.json({ success: false, error: 'Missing runId' }, { status: 400 });
        }
        const expired = await isExternalAgentRunExpired(runId, userId);
        return NextResponse.json({ success: true, expired });
      }

      default:
        return NextResponse.json({ success: false, error: 'Unknown action' }, { status: 400 });
    }
  });

  if (result === null) {
    return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
  }

  return result;
}
