import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { findInboxVerification } from '@/lib/apply/gmail-verification';
import { gmailCredentialFor } from '@/lib/gmail-credentials';
import { GmailSendError } from '@/lib/apply/gmail';
import { resolveWaitpoint, WaitpointNotOpenError } from '@/lib/waitpoint';
import { ApplyTaskStatus, REQUEUE_AFTER_INPUT_STATUSES, refreshApplyRunCounts, resumeParentAutopilotRuns } from '@/lib/apply/run';
import { recordEvent, JobEventType } from '@/lib/events';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VERIFICATION_LABEL = 'Verifieringskod eller magic link från e-post/SMS';

function promptObject(prompt: unknown): { provider?: string | null; applyUrl?: string | null } {
  return prompt && typeof prompt === 'object' && !Array.isArray(prompt)
    ? prompt as { provider?: string | null; applyUrl?: string | null }
    : {};
}

async function requeueJob(jobKey: string, waitpointId: string) {
  const tasks = await prisma.applyTask.findMany({
    where: {
      job_id: jobKey,
      status: { in: REQUEUE_AFTER_INPUT_STATUSES },
    },
    select: { id: true, apply_run_id: true },
  });

  if (tasks.length > 0) {
    await prisma.applyTask.updateMany({
      where: { id: { in: tasks.map((task) => task.id) } },
      data: {
        status: ApplyTaskStatus.QUEUED,
        phase: 'INBOX_VERIFICATION_FOUND',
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

  await prisma.job.updateMany({
    where: { id: jobKey, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
    data: { status: 'APPROVED', last_error: null, next_retry_at: null },
  });
  await recordEvent({
    jobKey,
    type: JobEventType.QUEUED,
    payload: { reason: 'inbox_verification_found', waitpointId, requeued: tasks.length },
    source: 'system',
  });
  return tasks.length;
}

export async function POST(req: Request) {
  let body: { id?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.id) return NextResponse.json({ success: false, error: 'Missing waitpoint id' }, { status: 400 });

  try {
    return await withUser(async (user) => {
      const wp = await prisma.waitpoint.findUnique({
        where: { id: body.id },
        select: { id: true, job_key: true, status: true, kind: true, prompt: true, created_at: true },
      });
      if (!wp) return NextResponse.json({ success: false, error: 'Waitpoint not found' }, { status: 404 });
      if (wp.status !== 'OPEN') return NextResponse.json({ success: true, alreadyResolved: wp.status === 'RESOLVED', status: wp.status });

      const job = await prisma.job.findUnique({
        where: { id: wp.job_key },
        select: { title: true, company: true, apply_target: true, url: true },
      });
      if (!(await gmailCredentialFor(user))) {
        return NextResponse.json({
          success: true,
          verification: { found: false, reason: 'gmail_not_connected' },
          needsReconnect: true,
          message: 'Gmail behöver kopplas med läsbehörighet innan workern kan hämta verifieringskoder automatiskt.',
        });
      }

      const prompt = promptObject(wp.prompt);
      const applyUrl = prompt.applyUrl ?? job?.apply_target ?? job?.url ?? null;
      const verification = await findInboxVerification(user, {
        provider: prompt.provider,
        company: job?.company,
        jobTitle: job?.title,
        applyUrl,
        expectedEmail: user.gmail_email ?? user.email,
        createdAfter: wp.created_at,
      });

      if (!verification.found) {
        return NextResponse.json({ success: true, verification, found: false });
      }

      const value = verification.kind === 'magic_link' ? verification.magicLink : verification.code;
      if (!value) return NextResponse.json({ success: true, verification: { found: false, reason: 'empty_verification_value' }, found: false });

      try {
        await resolveWaitpoint({
          id: wp.id,
          resolution: {
            confirmed: true,
            mode: 'inbox_verification_found',
            provider: prompt.provider ?? null,
            messageId: verification.messageId,
            subject: verification.subject,
            from: verification.from,
            kind: verification.kind,
            answers: [{ label: VERIFICATION_LABEL, value: value.slice(0, 500), transient: true }],
          },
        });
      } catch (error) {
        if (!(error instanceof WaitpointNotOpenError && error.currentStatus === 'RESOLVED')) throw error;
      }

      const requeued = await requeueJob(wp.job_key, wp.id);
      return NextResponse.json({
        success: true,
        found: true,
        requeued,
        verification: {
          found: true,
          kind: verification.kind,
          subject: verification.subject,
          from: verification.from,
          snippet: verification.snippet,
        },
      });
    });
  } catch (error) {
    if (error instanceof GmailSendError) {
      const needsReconnect = error.reason === 'permission_denied';
      return NextResponse.json({
        success: true,
        found: false,
        needsReconnect,
        verification: { found: false, reason: error.reason, detail: error.message },
        message: error.message,
      });
    }
    const message = error instanceof Error ? error.message : 'Inbox verification failed';
    logger.error('waitpoints/inbox-verification failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status: message === 'UNAUTHENTICATED' ? 401 : 500 });
  }
}
