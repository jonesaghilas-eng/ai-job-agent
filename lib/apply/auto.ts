import type { User } from '@prisma/client';
import { prisma } from '../db';
import { buildApplyPlan } from './index';
import { sendViaResend } from './email';
import { GmailSendError, sendViaGmail, gmailConfigured, userHasGmail } from './gmail';
import { submitWithBoundary } from './submission';
import { recordEvent, JobEventType } from '../events';
import {
  assertCurrentGroundedDocument,
  type DocumentProvenance,
} from '../grounded-documents';
import { verifiedCandidateSnapshotHash } from './snapshot-hashes';
import { resolveCurrentCvUpload } from './cv-artifact';
import { submissionDocumentHash } from './document-snapshot';

export type AutoApplyResult =
  | { applied: true }
  | { applied: false; reason: 'not_found' | 'not_email' | 'not_configured' | 'needs_verification' | 'gmail_api_disabled' | 'gmail_permission_denied' | 'email_grant_required' | 'ungrounded_document' };

/**
 * Auto-send a drafted EMAIL application for a job, end-to-end and idempotently:
 * compose → send via Resend through the two-phase submission boundary (no
 * duplicate sends on crash) → mark the job APPLIED + the application SUBMITTED.
 *
 * The external effect is reachable only from the worker route after it has
 * consumed a durable EMAIL_SEND grant.
 * Returns a reason instead of throwing for the expected "can't auto-send" cases
 * (no Resend config, not an email job) so the caller can leave it as a draft.
 */
export async function autoApplyEmail(
  user: User,
  jobId: string,
  authorization: {
    emailGrantAuthorized?: boolean;
    documentHash?: string;
  } = {},
): Promise<AutoApplyResult> {
  if (!authorization.emailGrantAuthorized) {
    return { applied: false, reason: 'email_grant_required' };
  }
  const job = await prisma.job.findFirst({
    where: { id: jobId, user_id: user.id },
    include: { applications: { orderBy: { timestamp: 'desc' }, take: 1 } },
  });
  if (!job) return { applied: false, reason: 'not_found' };

  const application = job.applications[0];
  if (!application) {
    return { applied: false, reason: 'ungrounded_document' };
  }
  try {
    const audit = application.critique_json
      ? JSON.parse(application.critique_json) as { provenance?: DocumentProvenance | null }
      : {};
    await assertCurrentGroundedDocument({
      user,
      job,
      text: application.cover_letter,
      provenance: audit.provenance,
      artifactType: 'COVER_LETTER',
    });
  } catch {
    return { applied: false, reason: 'ungrounded_document' };
  }
  const cvUpload = await prisma.$transaction(async (tx) => {
    const factHash = await verifiedCandidateSnapshotHash(tx, user.id);
    return resolveCurrentCvUpload(tx, user, job, factHash);
  });
  const currentDocumentHash = submissionDocumentHash({
    cvFile: user.cv_file,
    cvText: user.cv_text,
    cvUploadDocumentHash: cvUpload?.documentHash,
    coverLetter: application.cover_letter,
    coverLetterAuditJson: application.critique_json,
  });
  if (!authorization.documentHash || authorization.documentHash !== currentDocumentHash) {
    return { applied: false, reason: 'email_grant_required' };
  }
  const plan = buildApplyPlan({
    job,
    applicantName: user.name,
    coverLetter: application?.cover_letter ?? '',
    cvAttachment: cvUpload
      ? {
          filename: cvUpload.filename,
          content: cvUpload.bytes.toString('base64'),
          contentType: cvUpload.mime,
        }
      : null,
  });
  if (plan.method !== 'EMAIL') return { applied: false, reason: 'not_email' };

  // Prefer the user's own Gmail; fall back to a shared Resend domain if set.
  const useGmail = gmailConfigured() && await userHasGmail(user);
  if (!useGmail && !plan.canAutoSend) return { applied: false, reason: 'not_configured' };

  let outcome;
  try {
    outcome = await submitWithBoundary({
      jobKey: job.id,
      mode: 'API_AUTO',
      deferExternalVerification: true,
      perform: async () => ({
        externalRef: useGmail
          ? await sendViaGmail(user, plan.email)
              .then((sent) => sent.id)
              .catch(async (error) => {
                if (error instanceof GmailSendError && plan.canAutoSend) {
                  return (await sendViaResend(plan.email)).id;
                }
                throw error;
              })
          : (await sendViaResend(plan.email)).id,
      }),
    });
  } catch (error) {
    if (error instanceof GmailSendError) {
      if (error.reason === 'service_disabled') return { applied: false, reason: 'gmail_api_disabled' };
      if (error.reason === 'permission_denied') return { applied: false, reason: 'gmail_permission_denied' };
    }
    throw error;
  }
  if (outcome.status === 'NEEDS_VERIFICATION') return { applied: false, reason: 'needs_verification' };

  await prisma.$transaction(async (tx) => {
    await tx.job.updateMany({
      where: { id: job.id, user_id: user.id, status: { notIn: ['APPLIED', 'REJECTED'] } },
      data: { status: outcome.status === 'SUBMIT_UNVERIFIED' ? 'SUBMIT_UNVERIFIED' : 'APPLIED' },
    });
    if (application) {
      await tx.application.update({
        where: { id: application.id, user_id: user.id },
        data: { status: outcome.status === 'SUBMIT_UNVERIFIED' ? 'SUBMIT_UNVERIFIED' : 'SUBMITTED' },
      });
    }
  });
  await recordEvent({
    jobKey: job.id,
    type: JobEventType.WORKER_STEP,
    payload: {
      step: outcome.status === 'SUBMIT_UNVERIFIED'
        ? 'E-postansökan skickad - inväntar arbetsgivarens kvittens'
        : 'E-postansökan verifierad',
      detail: `${plan.email.subject} · till ${plan.email.to}`,
      method: useGmail ? 'GMAIL' : 'RESEND',
      subject: plan.email.subject,
      to: plan.email.to,
      externalRef: outcome.intent.external_ref ?? null,
      employerConfirmation: outcome.status !== 'SUBMIT_UNVERIFIED',
    },
    source: 'email',
  });
  return { applied: true };
}
