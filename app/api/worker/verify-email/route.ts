import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { confirmSubmittedFromExternal, type SubmissionEvidenceInput } from '@/lib/apply/submission';
import { ApplyTaskStatus, refreshApplyRunCounts } from '@/lib/apply/run';
import { prisma } from '@/lib/db';
import { getGmailMessageText } from '@/lib/apply/gmail';
import { findInboxVerification, relevant, type VerificationQuery } from '@/lib/apply/gmail-verification';
import { JobEventType } from '@/lib/events';
import { logger } from '@/lib/logger';

const GMAIL_MESSAGE_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const SYNTHETIC_MESSAGE_ID_PREFIX = 'magic-link:';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Confirm a submission using a Gmail inbox verification as the qualifying
 * external evidence. The worker has already clicked the magic link and
 * collected host network+DOM evidence. This endpoint stores the evidence,
 * marks the intent VERIFIED, and promotes the ApplyTask/Job/Application.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: {
    jobKey?: string;
    messageId?: string;
    magicLink?: string;
    evidence?: SubmissionEvidenceInput[];
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  if (typeof body.jobKey !== 'string' || !body.jobKey.trim() || body.jobKey.length > 160) {
    return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });
  }
  if (typeof body.messageId !== 'string' || !body.messageId.trim() || body.messageId.length > 180) {
    return NextResponse.json({ success: false, error: 'Missing messageId' }, { status: 400 });
  }
  if (body.magicLink !== undefined && (typeof body.magicLink !== 'string' || body.magicLink.length > 2048)) {
    return NextResponse.json({ success: false, error: 'Invalid magicLink' }, { status: 400 });
  }
  if (body.evidence !== undefined && (!Array.isArray(body.evidence) || body.evidence.length > 12)) {
    return NextResponse.json({ success: false, error: 'evidence must be an array' }, { status: 400 });
  }

  const malformedEvidence = body.evidence?.some((item) => (
    ['source', 'type', 'strength', 'hash', 'correlationKey', 'value'].some((key) => {
      const value = item[key as keyof SubmissionEvidenceInput];
      return value !== undefined && (typeof value !== 'string' || value.length > (key === 'value' ? 512 : 180));
    })
  ));
  if (malformedEvidence) {
    return NextResponse.json({ success: false, error: 'Invalid evidence entries' }, { status: 400 });
  }

  const out = await withJobOwner(body.jobKey!, async (userId) => {
    const [user, job] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, google_sub: true, gmail_refresh_token: true },
      }),
      prisma.job.findUnique({
        where: { id: body.jobKey },
        select: { id: true, user_id: true, title: true, company: true, source: true, url: true },
      }),
    ]);
    if (!user?.gmail_refresh_token) {
      throw new Error('Gmail not connected for this user');
    }
    if (!job) {
      throw new Error('Job not found');
    }

    // Verify the claimed Gmail message ourselves; never promote a submission
    // solely on a worker-reported messageId or a magic-link hash.
    let verifiedMessageId = body.messageId!;
    if (!body.messageId!.startsWith(SYNTHETIC_MESSAGE_ID_PREFIX)) {
      const message = await getGmailMessageText(user, body.messageId!);
      if (!message?.text) {
        throw new Error('Gmail message not found or unreadable');
      }
      const messageAt = Number(message.internalDate ?? 0);
      if (!messageAt || Date.now() - messageAt > GMAIL_MESSAGE_MAX_AGE_MS) {
        throw new Error('Gmail message is too old to be this application');
      }
      const fullText = `${message.headers.subject ?? ''}\n${message.headers.from ?? ''}\n${message.snippet ?? ''}\n${message.text}`;
      const query: VerificationQuery = {
        provider: job.source,
        company: job.company,
        jobTitle: job.title,
        applyUrl: body.magicLink ?? job.url,
        expectedEmail: user.email,
        createdAfter: new Date(messageAt - 60_000),
      };
      if (!relevant(query, fullText)) {
        throw new Error('Gmail message does not correlate with this job');
      }
      if (body.magicLink && !fullText.toLowerCase().includes(body.magicLink.toLowerCase())) {
        throw new Error('Magic link not found in the fetched Gmail message');
      }
    } else {
      // Synthetic "magic-link:" id means the link came from a waitpoint, not a
      // confirmed inbox search. Fall back to a host-side inbox search for the
      // exact link so we still correlate with a real message.
      if (!body.magicLink) {
        throw new Error('Synthetic messageId requires a magicLink to correlate');
      }
      const found = await findInboxVerification(user, {
        provider: job.source,
        company: job.company,
        jobTitle: job.title,
        applyUrl: body.magicLink,
        expectedEmail: user.email,
      });
      if (!found.found || found.kind !== 'magic_link' || !found.magicLink) {
        throw new Error('Could not correlate magic link with a current Gmail message');
      }
      if (found.magicLink.toLowerCase() !== body.magicLink.toLowerCase()) {
        throw new Error('Fetched message does not contain the claimed magic link');
      }
      verifiedMessageId = found.messageId;
    }

    const externalRef = `gmail-verification:${verifiedMessageId}`;
    const existingOwner = await prisma.submissionIntent.findFirst({
      where: { external_ref: externalRef, status: 'VERIFIED', job_key: { not: job.id } },
    });
    if (existingOwner) {
      throw new Error('Gmail message already used to verify another job');
    }

    const intent = await confirmSubmittedFromExternal(job.id, externalRef, body.evidence);

    const tasks = await prisma.applyTask.findMany({
      where: {
        job_id: body.jobKey,
        status: { notIn: [ApplyTaskStatus.SUBMITTED_VERIFIED, ApplyTaskStatus.SKIPPED] },
      },
      select: { id: true, apply_run_id: true },
    });

    await prisma.$transaction(async (tx) => {
      await tx.job.updateMany({
        where: { id: body.jobKey, status: { notIn: ['REJECTED', 'DISCARDED'] } },
        data: { status: 'APPLIED', last_error: null, retry_count: 0, next_retry_at: null },
      });

      const application = await tx.application.findFirst({
        where: { job_id: body.jobKey },
        orderBy: { timestamp: 'desc' },
        select: { id: true },
      });
      if (application) {
        await tx.application.updateMany({
          where: { id: application.id },
          data: { status: 'SUBMITTED' },
        });
      }

      if (tasks.length > 0) {
        await tx.applyTask.updateMany({
          where: { id: { in: tasks.map((task) => task.id) } },
          data: {
            status: ApplyTaskStatus.SUBMITTED_VERIFIED,
            phase: 'EMAIL_VERIFIED',
            lease_until: null,
            worker_id: null,
            next_attempt_at: null,
            last_error: null,
          },
        });
      }

      await tx.jobEvent.create({
        data: {
          job_key: body.jobKey!,
          type: JobEventType.SUBMITTED,
          payload: {
            intent_id: intent.id,
            mode: intent.mode,
            external_ref: externalRef,
            magic_link: body.magicLink ?? null,
          },
          source: 'host',
        },
      });
    });

    const runIds = [...new Set(tasks.map((task) => task.apply_run_id).filter(Boolean))];
    await Promise.all(runIds.map((runId) => refreshApplyRunCounts(runId))).catch((error) => {
      logger.error('verify-email refresh failed:', { error: error instanceof Error ? error.message : String(error) });
    });

    return { ok: true, intentId: intent.id, applyRunIds: runIds };
  });
  if (out === null) {
    return NextResponse.json({ success: false, error: 'Unknown jobKey' }, { status: 404 });
  }

  return NextResponse.json({ success: true, ...out });
}
