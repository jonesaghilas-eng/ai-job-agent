import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { recordEvent, JobEventType } from '@/lib/events';
import { submissionKey } from '@/lib/apply/submission';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  let body: { jobId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobId) return NextResponse.json({ success: false, error: 'Missing jobId' }, { status: 400 });

  return withUser(async (user) => {
    const job = await prisma.job.findFirst({
      where: { id: body.jobId, user_id: user.id },
      select: { id: true, status: true, apply_method: true, apply_target: true },
    });
    if (!job) return NextResponse.json({ success: false, error: 'Job not found' }, { status: 404 });
    if (job.status === 'SUBMIT_UNVERIFIED') {
      return NextResponse.json({
        success: false,
        error: 'Submitutfallet är osäkert. Kontrollera portalen eller invänta verifiering; Nexus får aldrig skicka om ansökan automatiskt.',
      }, { status: 409 });
    }
    if (['APPLIED', 'REJECTED', 'DISCARDED'].includes(job.status)) {
      return NextResponse.json({ success: false, error: 'Jobbet är redan avslutat.' }, { status: 409 });
    }
    const uncertainIntent = await prisma.submissionIntent.findFirst({
      where: {
        user_id: user.id,
        job_key: job.id,
        status: { in: ['IN_FLIGHT', 'RECOVERING', 'SUBMIT_UNVERIFIED'] },
      },
      select: { id: true },
    });
    if (uncertainIntent) {
      return NextResponse.json({
        success: false,
        error: 'En tidigare submit kan ha skett. Ansökan är låst tills den har verifierats eller granskats.',
      }, { status: 409 });
    }

    const deadLetters = await prisma.deadLetter.findMany({
      where: { user_id: user.id, task_type: 'BROWSER_APPLY', resolved_at: null },
      select: { id: true, payload: true },
    });
    const deadLetterIds = deadLetters
      .filter((d) => {
        const payload = d.payload;
        return payload && typeof payload === 'object' && 'jobKey' in payload && payload.jobKey === job.id;
      })
      .map((d) => d.id);

    await prisma.$transaction(async (tx) => {
      await tx.job.update({
        where: { id: job.id },
        data: { status: 'APPROVED', last_error: null, retry_count: 0, next_retry_at: null },
      });
      await tx.application.updateMany({
        where: { job_id: job.id, status: { notIn: ['SUBMITTED', 'REJECTED'] } },
        data: { status: 'APPROVED' },
      });
      await tx.waitpoint.updateMany({
        where: { user_id: user.id, job_key: job.id, status: 'OPEN' },
        data: { status: 'EXPIRED' },
      });
      if (deadLetterIds.length > 0) {
        await tx.deadLetter.updateMany({
          where: { id: { in: deadLetterIds } },
          data: { resolved_at: new Date() },
        });
      }
      await tx.submissionIntent.updateMany({
        where: {
          idempotency_key: submissionKey(job.id),
          status: 'FAILED',
        },
        data: { status: 'PREPARED', last_error: null, in_flight_at: null },
      });
    }, { timeout: 20_000, maxWait: 10_000 });

    await recordEvent({
      jobKey: job.id,
      type: JobEventType.QUEUED,
      payload: { reason: 'manual_retry_after_worker_error' },
      source: 'retry',
    });

    return NextResponse.json({ success: true });
  });
}
