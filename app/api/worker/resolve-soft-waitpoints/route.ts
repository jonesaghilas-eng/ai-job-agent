import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, runWithTenant, setOperator } from '@/lib/tenant';
import { isHardHumanWaitpoint } from '@/lib/waitpoint';
import { recordEvent, JobEventType } from '@/lib/events';
import { ApplyTaskStatus, REQUEUE_AFTER_INPUT_STATUSES, refreshApplyRunCounts, resumeParentAutopilotRuns } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  let body: { dryRun?: boolean; limit?: number };
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const dryRun = body.dryRun === true;
  const limit = Math.min(Math.max(Number(body.limit ?? 100), 1), 500);

  const soft = await runAsOperator(async () => {
    const open = await prisma.waitpoint.findMany({
      where: { status: 'OPEN' },
      orderBy: { created_at: 'asc' },
      take: limit,
      select: { id: true, user_id: true, job_key: true, kind: true, prompt: true },
    });
    return open.filter((wp) => !isHardHumanWaitpoint(wp));
  });

  if (dryRun) {
    return NextResponse.json({
      success: true,
      dryRun: true,
      count: soft.length,
      waitpoints: soft.map((wp) => ({ id: wp.id, jobKey: wp.job_key, kind: wp.kind })),
    });
  }

  const jobKeys = [...new Set(soft.map((wp) => wp.job_key))];
  await runAsOperator(async () => {
    if (soft.length > 0) {
      await prisma.waitpoint.updateMany({
        where: { id: { in: soft.map((wp) => wp.id) }, status: 'OPEN' },
        data: {
          status: 'RESOLVED',
          resolved_at: new Date(),
          resolution: { confirmed: true, mode: 'autopilot_soft_waitpoint_sweep' },
        },
      });
    }
    if (jobKeys.length > 0) {
      await prisma.job.updateMany({
        where: { id: { in: jobKeys }, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
        data: { status: 'APPROVED', last_error: null, next_retry_at: null },
      });
      const tasks = await prisma.applyTask.findMany({
        where: {
          job_id: { in: jobKeys },
          status: { in: REQUEUE_AFTER_INPUT_STATUSES },
        },
        select: { id: true, apply_run_id: true },
      });
      if (tasks.length > 0) {
        await prisma.applyTask.updateMany({
          where: { id: { in: tasks.map((task) => task.id) } },
          data: {
            status: ApplyTaskStatus.QUEUED,
            phase: 'AUTOPILOT_SOFT_WAITPOINT_SWEEP',
            next_attempt_at: new Date(),
            lease_until: null,
            worker_id: null,
            last_error: null,
            attempt_count: 0,
            attempt_phase: null,
            phase_attempt_count: 0,
            phase_started_at: null,
            phase_deadline_at: null,
          },
        });
        const applyRunIds = [...new Set(tasks.map((task) => task.apply_run_id))];
        await resumeParentAutopilotRuns(applyRunIds);
        await Promise.all(applyRunIds.map((runId) => refreshApplyRunCounts(runId)));
      }
    }
  });

  await Promise.all(
    soft.map((wp) =>
      runWithTenant(wp.user_id, async () => {
        await recordEvent({
          jobKey: wp.job_key,
          type: JobEventType.WAITPOINT_RESOLVED,
          payload: { waitpoint_id: wp.id, kind: wp.kind, mode: 'autopilot_soft_waitpoint_sweep' },
          source: 'autopilot',
        });
        await recordEvent({
          jobKey: wp.job_key,
          type: JobEventType.QUEUED,
          payload: { reason: 'autopilot_soft_waitpoint_sweep' },
          source: 'autopilot',
        });
      }),
    ),
  );

  return NextResponse.json({ success: true, dryRun: false, resolved: soft.length, jobKeys });
}
