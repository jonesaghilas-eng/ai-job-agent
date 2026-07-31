import type { User } from '@prisma/client';
import { prisma } from '../db';
import { autoApplyEmail } from './auto';
import { draftForJob } from './draft';
import { recordEvent, JobEventType } from '../events';
import { WaitpointKind } from '../waitpoint';
import { logger } from '@/lib/logger';

/**
 * Tiered apply for ONE job — pick the best automatable channel:
 *   1. EMAIL  → send via the user's Gmail (else Resend) through the two-phase
 *               boundary, mark APPLIED. (Fully automatic.)
 *   2. FORM / EXTERNAL → can't be submitted without a browser; left DRAFTED and
 *               reported as queued for the browser agent (slice 3 / the worker
 *               queue already serves these).
 * Returns a typed status so the batch caller can summarize without throwing.
 */
export type TierStatus =
  | 'sent'
  | 'queued_browser'
  | 'needs_email_setup'
  | 'no_draft'
  | 'skipped'
  | 'not_found'
  | 'failed';

/** Status + a human-readable detail (esp. WHY something failed) for the UI/logs. */
export interface TierResult {
  status: TierStatus;
  detail?: string;
}

export async function applyTiered(user: User, jobId: string): Promise<TierResult> {
  const job = await prisma.job.findFirst({
    where: { id: jobId, user_id: user.id },
    include: { applications: { orderBy: { timestamp: 'desc' }, take: 1 } },
  });
  if (!job) return { status: 'not_found' };
  if (['APPLIED', 'REJECTED'].includes(job.status)) return { status: 'skipped' };

  const isEmail = job.apply_method === 'EMAIL' && Boolean(job.apply_target);

  // Email applications need a cover letter before sending. Browser/form
  // applications should still be queued even if drafting fails; the worker can
  // fill what it can and open waitpoints for missing info instead of dead-ending.
  let draftError: string | undefined;
  if (!job.applications[0]?.cover_letter?.trim()) {
    try {
      await draftForJob(user, jobId);
    } catch (e) {
      draftError = e instanceof Error ? e.message : 'draft failed';
      logger.error(`applyTiered draft failed for ${jobId}:`, { error: draftError });
      if (isEmail) return { status: 'no_draft', detail: draftError };
    }
  }

  if (isEmail) {
    try {
      const res = await autoApplyEmail(user, jobId);
      if (res.applied) {
        await recordEvent({ jobKey: jobId, type: JobEventType.SUBMITTED, source: 'email' });
        return { status: 'sent' };
      }
      if (res.reason === 'not_configured') return { status: 'needs_email_setup' };
      if (res.reason === 'gmail_api_disabled') return { status: 'needs_email_setup', detail: 'Gmail API är inte aktiverat i Google Cloud-projektet. Aktivera Gmail API eller konfigurera Resend fallback.' };
      if (res.reason === 'gmail_permission_denied') return { status: 'needs_email_setup', detail: 'Gmail saknar behörighet att skicka. Koppla Gmail igen och godkänn skicka-behörighet.' };
      if (res.reason === 'not_email') return { status: 'queued_browser' };
      return { status: 'failed', detail: `email: ${res.reason}` };
    } catch (e) {
      const detail = e instanceof Error ? e.message : 'send failed';
      logger.error(`applyTiered email failed for ${jobId}:`, { error: detail });
      return { status: 'failed', detail };
    }
  }

  // FORM / EXTERNAL stays on the browser path. An address discovered only in
  // free page/ad text is not a verified recipient and must never be promoted to
  // an email side effect here; the worker isolates it as a per-job waitpoint.
  await prisma.$transaction(async (tx) => {
    await tx.job.updateMany({
      where: { id: jobId, user_id: user.id, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
      data: { status: 'APPROVED' },
    });
    const latest = await tx.application.findFirst({
      where: { user_id: user.id, job_id: jobId },
      orderBy: { timestamp: 'desc' },
      select: { id: true },
    });
    if (latest) {
      await tx.application.update({ where: { id: latest.id }, data: { status: 'APPROVED' } });
    }
    await tx.waitpoint.updateMany({
      where: { user_id: user.id, job_key: jobId, kind: WaitpointKind.CONFIRM_SUBMIT, status: 'OPEN' },
      data: { status: 'EXPIRED' },
    });
    await tx.waitpoint.create({
      data: {
        user_id: user.id,
        job_key: jobId,
        kind: WaitpointKind.CONFIRM_SUBMIT,
        status: 'RESOLVED',
        resolution: { confirmed: true, mode: 'preauthorized_apply_click' },
        resolved_at: new Date(),
        prompt: {
          summary: 'Användaren tryckte Ansök och gav workern mandat att fylla och skicka ansökan om inga blockeringar uppstår.',
          applyUrl: job.apply_target ?? job.url,
          filled: [],
          missing: [],
          provider: null,
          stageReport: [],
        },
      },
    });
  }, { timeout: 20_000, maxWait: 10_000 });
  await recordEvent({ jobKey: jobId, type: JobEventType.QUEUED, source: 'app' });
  await recordEvent({
    jobKey: jobId,
    type: JobEventType.WAITPOINT_RESOLVED,
    payload: { kind: WaitpointKind.CONFIRM_SUBMIT, mode: 'preauthorized_apply_click' },
    source: 'human',
  });
  return { status: 'queued_browser', detail: draftError ? `queued_without_draft: ${draftError}` : undefined };
}

export interface BatchSummary {
  total: number;
  sent: number;
  queued_browser: number;
  needs_email_setup: number;
  no_draft: number;
  skipped: number;
  failed: number;
}

/**
 * Apply to every drafted job (or a given subset) using the tiered router. Emails
 * go out now; form/external are reported as needing the browser agent.
 */
export async function applyBatch(user: User, jobIds?: string[]): Promise<BatchSummary> {
  // Explicit selection: take exactly those non-terminal jobs (draft-if-missing).
  // No selection: only already-drafted jobs (don't mass-draft the whole board).
  // Capped so inline drafting can't blow the request time budget.
  const where = jobIds?.length
    ? { id: { in: jobIds }, status: { notIn: ['APPLIED', 'REJECTED'] } }
    : { status: 'DRAFTED' };
  const jobs = await prisma.job.findMany({ where, select: { id: true }, take: 12 });

  const summary: BatchSummary = {
    total: jobs.length,
    sent: 0,
    queued_browser: 0,
    needs_email_setup: 0,
    no_draft: 0,
    skipped: 0,
    failed: 0,
  };

  for (const j of jobs) {
    try {
      const { status } = await applyTiered(user, j.id);
      summary[status === 'not_found' ? 'failed' : status] += 1;
    } catch (err) {
      logger.error('applyBatch failed for', { jobId: j.id, error: err instanceof Error ? err.message : String(err) });
      summary.failed += 1;
    }
  }
  return summary;
}
