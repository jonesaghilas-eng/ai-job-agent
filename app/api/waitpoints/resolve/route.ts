import { NextResponse } from 'next/server';
import { resolveWaitpoint, WaitpointNotOpenError } from '@/lib/waitpoint';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';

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
          status: { in: [ApplyTaskStatus.BLOCKED_HUMAN, ApplyTaskStatus.FAILED, ApplyTaskStatus.SUBMIT_UNVERIFIED] },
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
          },
        });
        await Promise.all([...new Set(blockedTasks.map((task) => task.apply_run_id))].map((runId) => refreshApplyRunCounts(runId)));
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
    console.error('Resolve waitpoint failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to resolve waitpoint' }, { status: 500 });
  }
}
