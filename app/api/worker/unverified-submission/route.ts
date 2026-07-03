import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { recordEvent, JobEventType } from '@/lib/events';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_SUBMIT_UNVERIFIED_ATTEMPTS = Math.max(1, Number(process.env.MAX_SUBMIT_UNVERIFIED_ATTEMPTS ?? '1'));

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; externalRef?: string; reason?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });

  const out = await withJobOwner(body.jobKey, async () => {
    await prisma.$transaction(async (tx) => {
      await tx.job.updateMany({
        where: { id: body.jobKey, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
        data: { status: 'SUBMIT_UNVERIFIED', last_error: body.reason ?? 'submit_clicked_no_confirmation' },
      });
      const application = await tx.application.findFirst({
        where: { job_id: body.jobKey },
        orderBy: { timestamp: 'desc' },
      });
      if (application) {
        await tx.application.update({ where: { id: application.id }, data: { status: 'SUBMIT_UNVERIFIED' } });
      }
      await tx.submissionIntent.updateMany({
        where: {
          idempotency_key: `submit:${body.jobKey}`,
          status: { in: ['IN_FLIGHT', 'RECOVERING'] },
        },
        data: { status: 'FAILED', last_error: body.reason ?? 'submit_clicked_no_confirmation' },
      });
      await tx.applyTask.updateMany({
        where: {
          job_id: body.jobKey,
          attempt_count: { lt: MAX_SUBMIT_UNVERIFIED_ATTEMPTS },
          status: { notIn: [ApplyTaskStatus.SUBMITTED_VERIFIED, ApplyTaskStatus.SKIPPED] },
        },
        data: {
          status: ApplyTaskStatus.RETRY_SCHEDULED,
          phase: 'SUBMIT_UNVERIFIED_RETRY_SCHEDULED',
          lease_until: null,
          worker_id: null,
          next_attempt_at: new Date(Date.now() + 60_000),
          last_error: body.reason ?? 'submit clicked but no success signal detected',
        },
      });
      await tx.applyTask.updateMany({
        where: {
          job_id: body.jobKey,
          attempt_count: { gte: MAX_SUBMIT_UNVERIFIED_ATTEMPTS },
          status: { notIn: [ApplyTaskStatus.SUBMITTED_VERIFIED, ApplyTaskStatus.SKIPPED] },
        },
        data: {
          status: ApplyTaskStatus.SUBMIT_UNVERIFIED,
          phase: 'SUBMIT_CLICKED_UNVERIFIED_EXHAUSTED',
          lease_until: null,
          worker_id: null,
          next_attempt_at: null,
          last_error: body.reason ?? 'submit_clicked_no_confirmation',
        },
      });
    }, { timeout: 20_000, maxWait: 10_000 });
    const tasks = await prisma.applyTask.findMany({ where: { job_id: body.jobKey }, select: { apply_run_id: true } });
    await Promise.all([...new Set(tasks.map((task) => task.apply_run_id))].map((runId) => refreshApplyRunCounts(runId)));

    await recordEvent({
      jobKey: body.jobKey!,
      type: JobEventType.WORKER_STEP,
      payload: {
        step: 'Submit klickad men inte verifierad',
        detail: body.reason ?? 'Ingen bekräftelsesida eller bekräftelsetext hittades.',
        externalRef: body.externalRef ?? null,
      },
      source: 'worker',
    });
  });

  if (out === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
  return NextResponse.json({ success: true });
}
