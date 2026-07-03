import type { Job } from '@prisma/client';
import { buildMailto, canAutoSendEmail, composeApplicationEmail, type EmailAttachment, type EmailPackage } from './email';

/**
 * Submission router. Picks an adapter from the job's classified apply method.
 * Email is fully supported today; FORM/EXTERNAL return the target URL for the
 * (planned) agentic browser adapter or a manual handoff.
 */
export type ApplyPlan =
  | {
      method: 'EMAIL';
      email: EmailPackage;
      mailto: string;
      canAutoSend: boolean;
    }
  | {
      method: 'FORM' | 'EXTERNAL';
      url: string;
    };

export function buildApplyPlan(args: {
  job: Pick<Job, 'title' | 'company' | 'url' | 'apply_method' | 'apply_target'>;
  applicantName: string;
  coverLetter: string;
  cvAttachment?: EmailAttachment | null;
}): ApplyPlan {
  const { job } = args;

  if (job.apply_method === 'EMAIL' && job.apply_target) {
    const email = composeApplicationEmail({
      to: job.apply_target,
      jobTitle: job.title,
      company: job.company,
      applicantName: args.applicantName,
      coverLetter: args.coverLetter,
      attachment: args.cvAttachment ?? null,
    });
    return { method: 'EMAIL', email, mailto: buildMailto(email), canAutoSend: canAutoSendEmail() };
  }

  return {
    method: job.apply_method === 'FORM' ? 'FORM' : 'EXTERNAL',
    url: job.apply_target || job.url,
  };
}
