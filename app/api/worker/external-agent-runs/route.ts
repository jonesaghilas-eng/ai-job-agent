import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import {
  createExternalAgentRun,
  startExternalAgentRun,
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
  | 'start'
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
        if (typeof engine !== 'string' || !engine.trim()) {
          return NextResponse.json({ success: false, error: 'Missing engine' }, { status: 400 });
        }
        const budgetUsd = typeof body.budgetUsd === 'number' ? body.budgetUsd : undefined;
        const deadlineMs = typeof body.deadlineMs === 'number' ? body.deadlineMs : undefined;
        const applyTaskId = typeof body.applyTaskId === 'string' ? body.applyTaskId : undefined;
        const run = await createExternalAgentRun({
          userId,
          jobKey,
          applyTaskId,
          engine: engine as 'playwright' | 'stagehand' | 'skyvern',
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
