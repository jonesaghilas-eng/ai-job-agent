import { randomBytes } from 'node:crypto';
import type { Job, User } from '@prisma/client';
import { prisma } from '../db';
import { parsePreferences } from '../preferences';
import { canPerformRight, getAutonomyPolicy } from '../autonomy/policy';
import {
  completeSideEffectGrant,
  consumeSideEffectGrant,
  issueSideEffectGrant,
  markSideEffectGrantPossiblyCommitted,
  verifyEmailRecipient,
  type SideEffectBinding,
} from './side-effect-grants';
import { autoApplyEmail } from './auto';
import { ApplyTaskStatus, refreshApplyRunCounts } from './run';
import { SubmitQuotaUnavailableError } from './submission';

const HOST_EMAIL_WORKER = 'nexus-host-email-executor';
const HOST_EMAIL_LEASE_MS = 60_000;

type EmailJob = Pick<
  Job,
  'id' | 'user_id' | 'title' | 'company' | 'url' | 'apply_method' | 'apply_target'
>;

export type HostEmailExecutionResult =
  | { status: 'SENT_UNVERIFIED'; taskId: string }
  | { status: 'VERIFIED'; taskId: string }
  | { status: 'BLOCKED'; taskId: string | null; reason: string }
  | { status: 'POSSIBLY_COMMITTED'; taskId: string; reason: string };

class EmailExecutorAbort extends Error {
  constructor(
    readonly code: string,
    readonly taskId: string | null = null,
  ) {
    super(code);
  }
}

export function strictEmailRecipientFromTarget(raw: string | null): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  try {
    if (/^mailto:/i.test(candidate)) {
      candidate = decodeURIComponent(candidate.slice('mailto:'.length).split('?')[0] ?? '');
    }
  } catch {
    return null;
  }
  candidate = candidate.trim().toLowerCase();
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(candidate)
    ? candidate
    : null;
}

export function verifiedEmailExecutionTarget(job: EmailJob): {
  recipient: string;
  origin: string;
} | null {
  const recipient = strictEmailRecipientFromTarget(job.apply_target);
  if (!recipient || !verifyEmailRecipient({
    recipient,
    applyMethod: job.apply_method,
    applyTarget: job.apply_target,
    jobUrl: job.url,
  })) return null;
  try {
    const url = new URL(job.url);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return { recipient, origin: url.origin };
  } catch {
    return null;
  }
}

async function releaseHostLease(args: {
  userId: string;
  taskId: string;
  leaseId: string;
  fenceToken: string;
  generation: number;
}) {
  await prisma.browserLease.updateMany({
    where: {
      id: args.leaseId,
      user_id: args.userId,
      owner_task_id: args.taskId,
      fence_token: args.fenceToken,
      generation: args.generation,
      status: 'ACTIVE',
    },
    data: { status: 'RELEASED', lease_until: new Date() },
  });
}

async function parkTask(args: {
  taskId: string;
  attempt: number;
  cancelEpoch: number;
  status: string;
  phase: string;
  error: string | null;
}) {
  await prisma.applyTask.updateMany({
    where: {
      id: args.taskId,
      status: ApplyTaskStatus.BROWSER_RUNNING,
      worker_id: HOST_EMAIL_WORKER,
      attempt_count: args.attempt,
      cancel_epoch: args.cancelEpoch,
    },
    data: {
      status: args.status,
      phase: args.phase,
      worker_id: null,
      lease_until: null,
      next_attempt_at: null,
      last_error: args.error,
    },
  });
}

/**
 * Deterministic local executor for EMAIL jobs. It uses the same durable
 * task/fence/cancellation contract as browser work, consumes a one-use
 * EMAIL_SEND capability, and delegates the actual provider call to the
 * two-phase submission boundary. Nothing here asks a model to send.
 */
export async function executeAutonomousEmailApplication(args: {
  user: User;
  job: EmailJob;
  autopilotRunId: string;
  applyRunId: string;
}): Promise<HostEmailExecutionResult> {
  const policy = getAutonomyPolicy(parsePreferences(args.user.preferences_json));
  if (!parsePreferences(args.user.preferences_json).auto_apply || !canPerformRight(policy, 'email_send')) {
    return { status: 'BLOCKED', taskId: null, reason: 'EMAIL_CONSENT_REQUIRED' };
  }
  const target = verifiedEmailExecutionTarget(args.job);
  if (!target) {
    return { status: 'BLOCKED', taskId: null, reason: 'VERIFIED_EMAIL_RECIPIENT_REQUIRED' };
  }

  const fenceToken = randomBytes(32).toString('base64url');
  const now = new Date();
  let authority: {
    taskId: string;
    attempt: number;
    cancelEpoch: number;
    leaseId: string;
    generation: number;
  };
  try {
    authority = await prisma.$transaction(async (tx) => {
      const run = await tx.autopilotRun.findFirst({
        where: {
          id: args.autopilotRunId,
          user_id: args.user.id,
          status: 'RUNNING',
        },
        select: { cancel_epoch: true },
      });
      const applyRun = await tx.applyRun.findFirst({
        where: {
          id: args.applyRunId,
          user_id: args.user.id,
          autopilot_run_id: args.autopilotRunId,
          status: 'RUNNING',
        },
        select: { id: true },
      });
      if (!run || !applyRun) throw new EmailExecutorAbort('AUTOPILOT_NOT_RUNNING');

      const existing = await tx.applyTask.findFirst({
        where: { user_id: args.user.id, job_id: args.job.id },
        orderBy: { created_at: 'desc' },
      });
      if (existing && [
        ApplyTaskStatus.BROWSER_RUNNING,
        ApplyTaskStatus.READY_FOR_COMMIT,
        ApplyTaskStatus.SUBMIT_UNVERIFIED,
        ApplyTaskStatus.POSSIBLY_COMMITTED,
        ApplyTaskStatus.UNKNOWN_EXTERNAL_STATE,
        ApplyTaskStatus.SUBMITTED_VERIFIED,
      ].includes(existing.status as never)) {
        throw new EmailExecutorAbort(`EMAIL_TASK_${existing.status}`, existing.id);
      }

      const task = existing
        ? await tx.applyTask.update({
            where: { id: existing.id },
            data: {
              apply_run_id: args.applyRunId,
              status: ApplyTaskStatus.BROWSER_RUNNING,
              phase: 'HOST_EMAIL_CLAIMED',
              provider: 'HOST_EMAIL',
              worker_id: HOST_EMAIL_WORKER,
              attempt_count: { increment: 1 },
              cancel_epoch: run.cancel_epoch,
              lease_until: new Date(now.getTime() + HOST_EMAIL_LEASE_MS),
              next_attempt_at: null,
              last_error: null,
            },
          })
        : await tx.applyTask.create({
            data: {
              user_id: args.user.id,
              apply_run_id: args.applyRunId,
              job_id: args.job.id,
              status: ApplyTaskStatus.BROWSER_RUNNING,
              phase: 'HOST_EMAIL_CLAIMED',
              provider: 'HOST_EMAIL',
              worker_id: HOST_EMAIL_WORKER,
              attempt_count: 1,
              cancel_epoch: run.cancel_epoch,
              lease_until: new Date(now.getTime() + HOST_EMAIL_LEASE_MS),
              next_attempt_at: null,
            },
          });

      const priorLease = await tx.browserLease.findUnique({
        where: {
          user_id_profile_key: {
            user_id: args.user.id,
            profile_key: 'host-email',
          },
        },
      });
      if (
        priorLease
        && priorLease.status === 'ACTIVE'
        && priorLease.lease_until.getTime() > now.getTime()
        && priorLease.owner_task_id !== task.id
      ) {
        throw new EmailExecutorAbort('HOST_EMAIL_EXECUTOR_BUSY', task.id);
      }
      const generation = (priorLease?.generation ?? 0) + 1;
      const lease = priorLease
        ? await tx.browserLease.update({
            where: { id: priorLease.id },
            data: {
              owner_task_id: task.id,
              fence_token: fenceToken,
              generation,
              engine: 'PLAYWRIGHT',
              status: 'ACTIVE',
              cdp_url: null,
              session_metadata: { executor: HOST_EMAIL_WORKER },
              lease_until: new Date(now.getTime() + HOST_EMAIL_LEASE_MS),
            },
          })
        : await tx.browserLease.create({
            data: {
              user_id: args.user.id,
              profile_key: 'host-email',
              owner_task_id: task.id,
              fence_token: fenceToken,
              generation,
              engine: 'PLAYWRIGHT',
              status: 'ACTIVE',
              session_metadata: { executor: HOST_EMAIL_WORKER },
              lease_until: new Date(now.getTime() + HOST_EMAIL_LEASE_MS),
            },
          });
      return {
        taskId: task.id,
        attempt: task.attempt_count,
        cancelEpoch: task.cancel_epoch,
        leaseId: lease.id,
        generation: lease.generation,
      };
    });
  } catch (error) {
    if (error instanceof EmailExecutorAbort) {
      return { status: 'BLOCKED', taskId: error.taskId, reason: error.code };
    }
    throw error;
  }

  const binding: SideEffectBinding = {
    userId: args.user.id,
    taskId: authority.taskId,
    attempt: authority.attempt,
    workerId: HOST_EMAIL_WORKER,
    leaseToken: fenceToken,
    browserFence: authority.leaseId,
    browserLeaseGeneration: authority.generation,
    cancelEpoch: authority.cancelEpoch,
    origin: target.origin,
  };
  const issued = await issueSideEffectGrant(
    args.job.id,
    binding,
    { kind: 'EMAIL_SEND', recipient: target.recipient },
  );
  if (!issued.ok) {
    await parkTask({
      taskId: authority.taskId,
      attempt: authority.attempt,
      cancelEpoch: authority.cancelEpoch,
      status: ApplyTaskStatus.BLOCKED_HUMAN,
      phase: `EMAIL_${issued.reason}`,
      error: issued.reason,
    });
    await releaseHostLease({
      userId: args.user.id,
      taskId: authority.taskId,
      leaseId: authority.leaseId,
      fenceToken,
      generation: authority.generation,
    });
    await refreshApplyRunCounts(args.applyRunId);
    return { status: 'BLOCKED', taskId: authority.taskId, reason: issued.reason };
  }

  const consumed = await consumeSideEffectGrant({
    jobKey: args.job.id,
    grantId: issued.grant.grantId,
    token: issued.grant.token,
    binding,
    target: { kind: 'EMAIL_SEND', recipient: target.recipient },
  });
  if (!consumed.ok) {
    await parkTask({
      taskId: authority.taskId,
      attempt: authority.attempt,
      cancelEpoch: authority.cancelEpoch,
      status: ApplyTaskStatus.BLOCKED_HUMAN,
      phase: `EMAIL_${consumed.reason}`,
      error: consumed.reason,
    });
    await releaseHostLease({
      userId: args.user.id,
      taskId: authority.taskId,
      leaseId: authority.leaseId,
      fenceToken,
      generation: authority.generation,
    });
    await refreshApplyRunCounts(args.applyRunId);
    return { status: 'BLOCKED', taskId: authority.taskId, reason: consumed.reason };
  }

  try {
    const result = await autoApplyEmail(args.user, args.job.id, {
      emailGrantAuthorized: true,
      documentHash: consumed.grant.documentHash,
    });
    if (!result.applied) {
      await completeSideEffectGrant({
        userId: args.user.id,
        grantId: consumed.grant.grantId,
        token: consumed.grant.token,
        succeeded: false,
      });
      const uncertain = result.reason === 'needs_verification';
      await parkTask({
        taskId: authority.taskId,
        attempt: authority.attempt,
        cancelEpoch: authority.cancelEpoch,
        status: uncertain ? ApplyTaskStatus.SUBMIT_UNVERIFIED : ApplyTaskStatus.BLOCKED_HUMAN,
        phase: uncertain ? 'EMAIL_SEND_ALREADY_UNVERIFIED' : `EMAIL_${result.reason.toUpperCase()}`,
        error: result.reason,
      });
      return {
        status: uncertain ? 'POSSIBLY_COMMITTED' : 'BLOCKED',
        taskId: authority.taskId,
        reason: result.reason,
      };
    }

    const job = await prisma.job.findUnique({
      where: { id: args.job.id },
      select: { status: true },
    });
    const verified = job?.status === 'APPLIED';
    if (verified) {
      await completeSideEffectGrant({
        userId: args.user.id,
        grantId: consumed.grant.grantId,
        token: consumed.grant.token,
        succeeded: true,
      });
    } else {
      await markSideEffectGrantPossiblyCommitted({
        userId: args.user.id,
        grantId: consumed.grant.grantId,
        token: consumed.grant.token,
      });
    }
    await parkTask({
      taskId: authority.taskId,
      attempt: authority.attempt,
      cancelEpoch: authority.cancelEpoch,
      status: verified ? ApplyTaskStatus.SUBMITTED_VERIFIED : ApplyTaskStatus.SUBMIT_UNVERIFIED,
      phase: verified ? 'EMAIL_APPLIED_VERIFIED' : 'EMAIL_SENT_AWAITING_CONFIRMATION',
      error: null,
    });
    return {
      status: verified ? 'VERIFIED' : 'SENT_UNVERIFIED',
      taskId: authority.taskId,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof SubmitQuotaUnavailableError) {
      await completeSideEffectGrant({
        userId: args.user.id,
        grantId: consumed.grant.grantId,
        token: consumed.grant.token,
        succeeded: false,
      });
      await parkTask({
        taskId: authority.taskId,
        attempt: authority.attempt,
        cancelEpoch: authority.cancelEpoch,
        status: ApplyTaskStatus.BLOCKED_HUMAN,
        phase: `EMAIL_${error.reason.toUpperCase()}`,
        error: error.reason,
      });
      return { status: 'BLOCKED', taskId: authority.taskId, reason: error.reason };
    }
    await markSideEffectGrantPossiblyCommitted({
      userId: args.user.id,
      grantId: consumed.grant.grantId,
      token: consumed.grant.token,
    });
    await prisma.$transaction(async (tx) => {
      await tx.job.updateMany({
        where: { id: args.job.id, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
        data: { status: 'SUBMIT_UNVERIFIED', last_error: message },
      });
      const application = await tx.application.findFirst({
        where: { user_id: args.user.id, job_id: args.job.id },
        orderBy: { timestamp: 'desc' },
        select: { id: true },
      });
      if (application) {
        await tx.application.update({
          where: { id: application.id },
          data: { status: 'SUBMIT_UNVERIFIED' },
        });
      }
    });
    await parkTask({
      taskId: authority.taskId,
      attempt: authority.attempt,
      cancelEpoch: authority.cancelEpoch,
      status: ApplyTaskStatus.SUBMIT_UNVERIFIED,
      phase: 'EMAIL_SEND_OUTCOME_UNKNOWN',
      error: message,
    });
    return {
      status: 'POSSIBLY_COMMITTED',
      taskId: authority.taskId,
      reason: message,
    };
  } finally {
    await releaseHostLease({
      userId: args.user.id,
      taskId: authority.taskId,
      leaseId: authority.leaseId,
      fenceToken,
      generation: authority.generation,
    });
    await refreshApplyRunCounts(args.applyRunId);
  }
}
