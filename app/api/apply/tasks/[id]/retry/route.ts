import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { recordEvent, JobEventType } from '@/lib/events';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withUser(async () => {
    const task = await prisma.applyTask.findUnique({ where: { id } });
    if (!task) return NextResponse.json({ success: false, error: 'Task not found' }, { status: 404 });
    if (task.status === ApplyTaskStatus.SUBMITTED_VERIFIED) {
      return NextResponse.json({ success: false, error: 'Task is already verified submitted' }, { status: 409 });
    }

    await prisma.$transaction(async (tx) => {
      await tx.applyTask.update({
        where: { id },
        data: {
          status: ApplyTaskStatus.QUEUED,
          phase: 'MANUAL_RETRY',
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
      await tx.job.updateMany({
        where: { id: task.job_id, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
        data: { status: 'APPROVED', last_error: null, next_retry_at: null },
      });
      await tx.waitpoint.updateMany({
        where: { job_key: task.job_id, status: 'OPEN' },
        data: { status: 'EXPIRED' },
      });
    }, { timeout: 20_000, maxWait: 10_000 });

    await recordEvent({
      jobKey: task.job_id,
      type: JobEventType.QUEUED,
      payload: { reason: 'apply_task_retry', taskId: task.id, applyRunId: task.apply_run_id },
      source: 'autopilot',
    });
    const run = await refreshApplyRunCounts(task.apply_run_id);
    return NextResponse.json({ success: true, run });
  });
}
