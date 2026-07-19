import { NextResponse } from 'next/server';
import { resolveWaitpoint, WaitpointNotOpenError } from '@/lib/waitpoint';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { ApplyTaskStatus, REQUEUE_AFTER_INPUT_STATUSES, refreshApplyRunCounts, resumeParentAutopilotRuns } from '@/lib/apply/run';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Resolve a waitpoint (the human's one-tap commit / answer). State-guarded:
 * resolving an already-resolved or expired waitpoint returns 409 rather than
 * re-running the downstream effect.
 */
export async function POST(req: Request) {
  let body: { id?: string; resolution?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.id) {
    return NextResponse.json({ success: false, error: 'Missing waitpoint id' }, { status: 400 });
  }

  // resolution must be a plain JSON object (reject primitives/arrays); default it.
  const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (body.resolution !== undefined && !isPlainObject(body.resolution)) {
    return NextResponse.json({ success: false, error: 'resolution must be an object' }, { status: 400 });
  }

  try {
    return await withUser(async () => {
      const waitpoint = await resolveWaitpoint({
        id: body.id!,
        resolution: (body.resolution ?? { confirmed: true }) as object,
      });
      const blockedTasks = await prisma.applyTask.findMany({
        where: {
          job_id: waitpoint.job_key,
          status: { in: REQUEUE_AFTER_INPUT_STATUSES },
        },
        select: { id: true, apply_run_id: true },
      });
      if (blockedTasks.length > 0) {
        await prisma.applyTask.updateMany({
          where: { id: { in: blockedTasks.map((task) => task.id) } },
          data: {
            status: ApplyTaskStatus.QUEUED,
            phase: `WAITPOINT_${waitpoint.kind}_RESOLVED`,
            next_attempt_at: new Date(),
            lease_until: null,
            worker_id: null,
            last_error: null,
            // A resolved blocker supplies new state (answer, login or code), so
            // this is a fresh execution budget rather than attempt six of the
            // same failed browser state.
            attempt_count: 0,
            attempt_phase: null,
            phase_attempt_count: 0,
            phase_started_at: null,
            phase_deadline_at: null,
          },
        });
        const applyRunIds = [...new Set(blockedTasks.map((task) => task.apply_run_id))];
        await resumeParentAutopilotRuns(applyRunIds);
        await Promise.all(applyRunIds.map((runId) => refreshApplyRunCounts(runId)));
      }
      return NextResponse.json({ success: true, waitpoint });
    });
  } catch (error) {
    if (error instanceof WaitpointNotOpenError) {
      if (error.currentStatus === 'RESOLVED') {
        return NextResponse.json({ success: true, alreadyResolved: true });
      }
      return NextResponse.json(
        { success: false, error: error.message, status: error.currentStatus },
        { status: 409 },
      );
    }
    logger.error('Resolve waitpoint failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: 'Failed to resolve waitpoint' }, { status: 500 });
  }
}
