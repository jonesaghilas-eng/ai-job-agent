import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { recordEvent, JobEventType } from '@/lib/events';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';
import { notifyWorkerEvent } from '@/lib/notify';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; reason?: string; detail?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });

  const out = await withJobOwner(body.jobKey, async (userId) => {
    const tasks = await prisma.applyTask.findMany({
      where: { job_id: body.jobKey!, status: { notIn: [ApplyTaskStatus.SUBMITTED_VERIFIED, ApplyTaskStatus.SKIPPED] } },
      select: { id: true, apply_run_id: true },
    });
    const job = await prisma.job.findUnique({ where: { id: body.jobKey! }, select: { title: true, company: true } });
    await prisma.$transaction(async (tx) => {
      await tx.job.updateMany({
        where: { id: body.jobKey!, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
        data: { status: 'DISCARDED', last_error: body.reason ?? 'worker_skipped' },
      });
      if (tasks.length > 0) {
        await tx.applyTask.updateMany({
          where: { id: { in: tasks.map((task) => task.id) } },
          data: {
            status: ApplyTaskStatus.SKIPPED,
            phase: body.reason ?? 'WORKER_SKIPPED',
            last_error: body.detail ?? body.reason ?? 'worker_skipped',
            lease_until: null,
            worker_id: null,
          },
        });
      }
    }, { timeout: 20_000, maxWait: 10_000 });
    await Promise.all([...new Set(tasks.map((task) => task.apply_run_id))].map((runId) => refreshApplyRunCounts(runId)));
    await recordEvent({
      jobKey: body.jobKey!,
      type: JobEventType.WORKER_STEP,
      payload: { step: 'Autopilot hoppade över jobbet', detail: body.detail ?? body.reason ?? 'worker_skipped' },
      source: 'worker',
    });
    await notifyWorkerEvent({
      userId,
      kind: 'skipped',
      title: job?.title,
      company: job?.company,
      detail: body.detail ?? body.reason,
    });
  });

  if (out === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
  return NextResponse.json({ success: true });
}
