import type { User } from '@prisma/client';
import { prisma } from '../db';
import { cvAttachment } from '../cv';
import { buildApplyPlan } from './index';
import { sendViaResend } from './email';
import { sendViaGmail, gmailConfigured, userHasGmail } from './gmail';
import { submitWithBoundary } from './submission';

export type AutoApplyResult =
  | { applied: true }
  | { applied: false; reason: 'not_found' | 'not_email' | 'not_configured' | 'needs_verification' };

/**
 * Auto-send a drafted EMAIL application for a job, end-to-end and idempotently:
 * compose → send via Resend through the two-phase submission boundary (no
 * duplicate sends on crash) → mark the job APPLIED + the application SUBMITTED.
 *
 * Shared by the run loop (auto-apply mode) and the manual one-tap send route.
 * Returns a reason instead of throwing for the expected "can't auto-send" cases
 * (no Resend config, not an email job) so the caller can leave it as a draft.
 */
export async function autoApplyEmail(user: User, jobId: string): Promise<AutoApplyResult> {
  const job = await prisma.job.findUnique({
    where: { id: jobId },
    include: { applications: { orderBy: { timestamp: 'desc' }, take: 1 } },
  });
  if (!job) return { applied: false, reason: 'not_found' };

  const application = job.applications[0];
  const plan = buildApplyPlan({
    job,
    applicantName: user.name,
    coverLetter: application?.cover_letter ?? '',
    cvAttachment: cvAttachment(user),
  });
  if (plan.method !== 'EMAIL') return { applied: false, reason: 'not_email' };

  // Prefer the user's own Gmail; fall back to a shared Resend domain if set.
  const useGmail = gmailConfigured() && userHasGmail(user);
  if (!useGmail && !plan.canAutoSend) return { applied: false, reason: 'not_configured' };

  const outcome = await submitWithBoundary({
    jobKey: job.id,
    mode: 'API_AUTO',
    perform: async () => ({
      externalRef: useGmail
        ? (await sendViaGmail(user, plan.email)).id
        : (await sendViaResend(plan.email)).id,
    }),
  });
  if (outcome.status === 'NEEDS_VERIFICATION') return { applied: false, reason: 'needs_verification' };

  await prisma.$transaction(async (tx) => {
    await tx.job.updateMany({
      where: { id: job.id, status: { notIn: ['APPLIED', 'REJECTED'] } },
      data: { status: 'APPLIED' },
    });
    if (application) {
      await tx.application.update({ where: { id: application.id }, data: { status: 'SUBMITTED' } });
    }
  });
  return { applied: true };
}
