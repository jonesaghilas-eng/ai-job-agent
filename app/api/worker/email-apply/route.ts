import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { autoApplyEmail } from '@/lib/apply/auto';
import { recordEvent, JobEventType } from '@/lib/events';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';
import {
  completeSideEffectGrant,
  consumeSideEffectGrant,
  type SideEffectBinding,
} from '@/lib/apply/side-effect-grants';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

function parseEmail(value: string): string | null {
  const raw = value.trim();
  let decoded: string;
  try {
    decoded = raw.startsWith('mailto:')
      ? decodeURIComponent(raw.slice('mailto:'.length).split('?')[0] ?? '')
      : raw;
  } catch {
    return null;
  }
  const normalized = decoded.trim().toLowerCase();
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(normalized)
    ? normalized
    : null;
}

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: {
    jobKey?: string;
    email?: string;
    sourceUrl?: string;
    grantId?: string;
    grantToken?: string;
    taskId?: string;
    attempt?: number;
    workerId?: string;
    leaseToken?: string;
    browserFence?: string;
    browserLeaseGeneration?: number;
    cancelEpoch?: number;
    origin?: string;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  const email = parseEmail(body.email ?? '');
  if (!email) {
    return NextResponse.json({ success: false, error: 'A verified recipient is required' }, { status: 400 });
  }
  if (!body.grantId || !body.grantToken || !body.taskId || !body.workerId
    || !body.leaseToken || !body.browserFence || !body.origin
    || !Number.isSafeInteger(body.attempt)
    || !Number.isSafeInteger(body.browserLeaseGeneration)
    || !Number.isSafeInteger(body.cancelEpoch)) {
    return NextResponse.json({ success: true, status: 'not_sent', reason: 'email_send_grant_required' }, { status: 409 });
  }
  const authorized = {
    jobKey: body.jobKey,
    grantId: body.grantId,
    grantToken: body.grantToken,
    taskId: body.taskId,
    attempt: Number(body.attempt),
    workerId: body.workerId,
    leaseToken: body.leaseToken,
    browserFence: body.browserFence,
    browserLeaseGeneration: Number(body.browserLeaseGeneration),
    cancelEpoch: Number(body.cancelEpoch),
    origin: body.origin,
    sourceUrl: body.sourceUrl,
  };

  const out = await withJobOwner(authorized.jobKey, async (userId) => {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return { success: false, error: 'User not found', httpStatus: 404 };
    const job = await prisma.job.findUnique({
      where: { id: authorized.jobKey },
      include: { applications: { orderBy: { timestamp: 'desc' }, take: 1 } },
    });
    if (!job) return { success: false, error: 'Job not found', httpStatus: 404 };
    if (['APPLIED', 'REJECTED', 'DISCARDED'].includes(job.status)) {
      return { success: true, status: 'skipped', reason: 'job_already_final' };
    }
    if (!job.applications[0]?.cover_letter?.trim()) {
      return { success: true, status: 'not_sent', reason: 'approved_email_draft_required', httpStatus: 409 };
    }

    const grantBinding: SideEffectBinding = {
      userId,
      taskId: authorized.taskId,
      attempt: authorized.attempt,
      workerId: authorized.workerId,
      leaseToken: authorized.leaseToken,
      browserFence: authorized.browserFence,
      browserLeaseGeneration: authorized.browserLeaseGeneration,
      cancelEpoch: authorized.cancelEpoch,
      origin: authorized.origin,
    };
    const consumed = await consumeSideEffectGrant({
      jobKey: job.id,
      grantId: authorized.grantId,
      token: authorized.grantToken,
      binding: grantBinding,
      target: { kind: 'EMAIL_SEND', recipient: email },
    });
    if (!consumed.ok) {
      return { success: true, status: 'not_sent', reason: consumed.reason, httpStatus: 409 };
    }

    await prisma.job.update({
      where: { id: job.id },
      data: {
        apply_method: 'EMAIL',
        apply_target: email,
        last_error: null,
      },
    });
    const result = await autoApplyEmail(user, job.id, {
      emailGrantAuthorized: true,
      documentHash: consumed.grant.documentHash,
    });
    if (result.applied) {
      await completeSideEffectGrant({
        userId,
        grantId: authorized.grantId,
        token: authorized.grantToken,
        succeeded: true,
      });
      const currentJob = await prisma.job.findUnique({ where: { id: job.id }, select: { status: true } });
      const verified = currentJob?.status === 'APPLIED';
      const tasks = await prisma.applyTask.findMany({
        where: { job_id: job.id, status: { notIn: [ApplyTaskStatus.SUBMITTED_VERIFIED, ApplyTaskStatus.SKIPPED] } },
        select: { id: true, apply_run_id: true },
      });
      if (tasks.length > 0) {
        await prisma.applyTask.updateMany({
          where: { id: { in: tasks.map((task) => task.id) } },
          data: {
            status: verified ? ApplyTaskStatus.SUBMITTED_VERIFIED : ApplyTaskStatus.SUBMIT_UNVERIFIED,
            phase: verified ? 'EMAIL_APPLIED_VERIFIED' : 'EMAIL_SENT_AWAITING_CONFIRMATION',
            last_error: null,
            lease_until: null,
            worker_id: null,
          },
        });
        await Promise.all([...new Set(tasks.map((task) => task.apply_run_id))].map((runId) => refreshApplyRunCounts(runId)));
      }
      await recordEvent({
        jobKey: job.id,
        type: JobEventType.SUBMITTED,
        payload: { method: 'EMAIL', email, sourceUrl: authorized.sourceUrl ?? null, verified },
        source: 'worker-email',
      });
      return { success: true, status: verified ? 'sent' : 'sent_unverified' };
    }
    await completeSideEffectGrant({
      userId,
      grantId: authorized.grantId,
      token: authorized.grantToken,
      succeeded: false,
    });
    await recordEvent({
      jobKey: job.id,
      type: JobEventType.WORKER_STEP,
      payload: { step: 'E-postansökan kunde inte skickas automatiskt', detail: result.reason },
      source: 'worker-email',
    });
    return { success: true, status: 'not_sent', reason: result.reason };
  });

  if (out === null) return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
  if (out.success === false) {
    return NextResponse.json({ success: false, error: out.error }, { status: out.httpStatus ?? 500 });
  }
  return NextResponse.json(out, { status: 'httpStatus' in out ? out.httpStatus ?? 200 : 200 });
}
