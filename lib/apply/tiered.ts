import type { User } from '@prisma/client';
import { prisma } from '../db';
import { autoApplyEmail } from './auto';
import { draftForJob } from './draft';
import { recordEvent, JobEventType } from '../events';
import { WaitpointKind } from '../waitpoint';

/**
 * Find an APPLICATION-oriented email in free text (the job ad). Strict on purpose:
 * only addresses that clearly invite applications (jobb/ansök/apply/rekry/hr/…) —
 * so we don't fire a generic info@ when a real form exists. Skips noise.
 */
function discoverApplicationEmail(text: string): string | null {
  const all = [...text.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map((m) => m[0].toLowerCase());
  const clean = all.filter((e) => !/(no-?reply|noreply|donotreply|example\.|@sentry|@wixpress|\.(png|jpg|gif))/i.test(e));
  if (clean.length === 0) return null;
  // 1) an explicitly application-oriented address.
  const keyworded = clean.find((e) => /(jobb|jobs?|ansok|ansök|apply|application|rekry|recruit|\bhr\b|career|karriar|karriär|kontakt)/i.test(e));
  if (keyworded) return keyworded;
  // 2) else a company-domain address (not free webmail). In Swedish ads
  //    "skicka din ansökan till Namn@företag.se" IS the application contact.
  return clean.find((e) => !/@(gmail|hotmail|outlook|live|yahoo|icloud|me|msn)\./i.test(e)) ?? null;
}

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
  const job = await prisma.job.findUnique({
    where: { id: jobId },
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
      console.error(`applyTiered draft failed for ${jobId}:`, draftError);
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
      console.error(`applyTiered email failed for ${jobId}:`, detail);
      return { status: 'failed', detail };
    }
  }

  // FORM / EXTERNAL — before handing to the (Railway) browser worker, see if the
  // job ad carries an APPLICATION email. If so, complete it right here on the server
  // via Gmail: reliable, always-on, and it reaches "färdigskickat" even if the
  // browser worker is down. Only application-oriented addresses (jobb/ansök/hr/…)
  // trigger this; a bare info@ with a real form is left to the worker.
  const applicationEmail = discoverApplicationEmail(`${job.description ?? ''}\n${job.apply_target ?? ''}`);
  if (applicationEmail) {
    try {
      await prisma.job.update({ where: { id: jobId }, data: { apply_method: 'EMAIL', apply_target: applicationEmail } });
      const res = await autoApplyEmail(user, jobId);
      if (res.applied) {
        await recordEvent({ jobKey: jobId, type: JobEventType.SUBMITTED, payload: { method: 'EMAIL', email: applicationEmail, via: 'form_email_fallback' }, source: 'email' });
        return { status: 'sent', detail: `e-post: ${applicationEmail}` };
      }
      // Couldn't send (e.g. Gmail not connected) — restore the form target and let
      // the browser worker take it instead.
      await prisma.job.update({ where: { id: jobId }, data: { apply_method: job.apply_method, apply_target: job.apply_target } });
    } catch (e) {
      console.error(`applyTiered email-fallback failed for ${jobId}:`, e instanceof Error ? e.message : e);
      await prisma.job.update({ where: { id: jobId }, data: { apply_method: job.apply_method, apply_target: job.apply_target } }).catch(() => {});
    }
  }

  // No application email (or send failed) — drafted; the browser agent fills + submits it.
  await prisma.$transaction(async (tx) => {
    await tx.job.updateMany({
      where: { id: jobId, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
      data: { status: 'APPROVED' },
    });
    const latest = await tx.application.findFirst({
      where: { job_id: jobId },
      orderBy: { timestamp: 'desc' },
      select: { id: true },
    });
    if (latest) {
      await tx.application.update({ where: { id: latest.id }, data: { status: 'APPROVED' } });
    }
    await tx.waitpoint.updateMany({
      where: { job_key: jobId, kind: WaitpointKind.CONFIRM_SUBMIT, status: 'OPEN' },
      data: { status: 'EXPIRED' },
    });
    await tx.waitpoint.create({
      data: {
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
      console.error('applyBatch failed for', j.id, err);
      summary.failed += 1;
    }
  }
  return summary;
}
