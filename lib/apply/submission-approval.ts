import { prisma } from '@/lib/db';
import { logger } from '@/lib/logger';

/**
 * REVIEW_EACH mode creates exactly one SubmissionApproval per job per
 * application run, bound to the exact profile, document, form and policy
 * snapshots at the time of the review request.
 *
 * AUTONOMOUS mode never creates SubmissionApproval rows — the absence of a
 * row is itself a valid policy signal that all gates have passed.
 *
 * A policy version mismatch invalidates any pending approval; the user must
 * re-approve under the new policy.
 */

export type SubmissionApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';

export interface CreateSubmissionApprovalArgs {
  userId: string;
  applicationRunId: string;
  jobId: string;
  assessmentId: string;
  profileSnapshotId: string;
  documentHash: string;
  formHash: string;
  policyHash: string;
}

/** Open a new approval request. Idempotent per (user, run, job). */
export async function requestSubmissionApproval(
  args: CreateSubmissionApprovalArgs,
) {
  const existing = await prisma.submissionApproval.findUnique({
    where: {
      user_id_application_run_id_job_id: {
        user_id: args.userId,
        application_run_id: args.applicationRunId,
        job_id: args.jobId,
      },
    },
  });
  if (existing) {
    if (existing.policy_hash !== args.policyHash) {
      // Policy changed — expire the old one and create a fresh request.
      await prisma.submissionApproval.update({
        where: { id: existing.id },
        data: { status: 'EXPIRED' },
      });
      logger.info('SubmissionApproval expired due to policy change', {
        id: existing.id,
        oldPolicyHash: existing.policy_hash,
        newPolicyHash: args.policyHash,
      });
    } else {
      return existing;
    }
  }

  return prisma.submissionApproval.create({
    data: {
      user_id: args.userId,
      application_run_id: args.applicationRunId,
      job_id: args.jobId,
      assessment_id: args.assessmentId,
      profile_snapshot_id: args.profileSnapshotId,
      document_hash: args.documentHash,
      form_hash: args.formHash,
      policy_hash: args.policyHash,
      status: 'PENDING',
    },
  });
}

/** Approve a pending submission. Rejects if policy version mismatches. */
export async function approveSubmission(id: string, currentPolicyVersion: string) {
  const approval = await prisma.submissionApproval.findUniqueOrThrow({
    where: { id },
  });
  if (approval.policy_hash !== currentPolicyVersion) {
    throw new SubmissionApprovalPolicyMismatchError(id, approval.policy_hash, currentPolicyVersion);
  }
  if (approval.status !== 'PENDING') {
    throw new SubmissionApprovalNotPendingError(id, approval.status);
  }
  return prisma.submissionApproval.update({
    where: { id },
    data: { status: 'APPROVED', approved_at: new Date() },
  });
}

/** Reject a pending submission. */
export async function rejectSubmission(id: string) {
  const approval = await prisma.submissionApproval.findUniqueOrThrow({
    where: { id },
  });
  if (approval.status !== 'PENDING') {
    throw new SubmissionApprovalNotPendingError(id, approval.status);
  }
  return prisma.submissionApproval.update({
    where: { id },
    data: { status: 'REJECTED', rejected_at: new Date() },
  });
}

/** Check if a job has an active (APPROVED) submission approval under the current policy. */
export async function hasActiveApproval(
  userId: string,
  applicationRunId: string,
  jobId: string,
  currentPolicyVersion: string,
): Promise<boolean> {
  const approval = await prisma.submissionApproval.findUnique({
    where: {
      user_id_application_run_id_job_id: {
        user_id: userId,
        application_run_id: applicationRunId,
        job_id: jobId,
      },
    },
  });
  if (!approval) return false;
  if (approval.policy_hash !== currentPolicyVersion) return false;
  return approval.status === 'APPROVED';
}

/** Expire all pending approvals for a user (e.g. on mode change to OFF). */
export async function expirePendingApprovals(userId: string) {
  return prisma.submissionApproval.updateMany({
    where: { user_id: userId, status: 'PENDING' },
    data: { status: 'EXPIRED' },
  });
}

export class SubmissionApprovalNotPendingError extends Error {
  constructor(
    public readonly id: string,
    public readonly currentStatus: string,
  ) {
    super(`SubmissionApproval ${id} is not PENDING (status: ${currentStatus})`);
    this.name = 'SubmissionApprovalNotPendingError';
  }
}

export class SubmissionApprovalPolicyMismatchError extends Error {
  constructor(
    public readonly id: string,
    public readonly approvalPolicyHash: string,
    public readonly currentPolicyHash: string,
  ) {
    super(`SubmissionApproval ${id} policy mismatch`);
    this.name = 'SubmissionApprovalPolicyMismatchError';
  }
}
