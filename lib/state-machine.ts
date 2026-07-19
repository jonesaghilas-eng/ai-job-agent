import { prisma } from './db';
import { logger } from '@/lib/logger';

const allowedTransitions: Record<string, string[]> = {
  NEW: ["FETCHED", "CANDIDATE_BACKLOG"],
  FETCHED: ["SCORING", "CANDIDATE_BACKLOG"],
  SCORING: ["SCORED", "FAILED", "RETRY_PENDING"],
  SCORED: ["RANKED", "SCORED_OLD"],
  RANKED: ["DRAFTING"],
  DRAFTING: ["DRAFTED", "FAILED", "RETRY_PENDING"],
  DRAFTED: ["APPROVED", "REJECTED"],
  APPROVED: ["APPLIED"],
  // Retry transitions
  RETRY_PENDING: ["FETCHED", "SCORING", "DRAFTING"],
  FAILED: ["RETRY_PENDING"]
};

export class IllegalStateTransitionError extends Error {
  constructor(jobId: string, from: string, to: string) {
    super(`Illegal state transition for job ${jobId}: ${from} -> ${to}`);
    this.name = 'IllegalStateTransitionError';
  }
}

/**
 * Atomically transitions a job's status using the DB as the lock.
 */
export async function transitionJobState(jobId: string, expectedPreviousState: string, newState: string) {
  const allowed = allowedTransitions[expectedPreviousState];
  if (!allowed || !allowed.includes(newState)) {
    throw new IllegalStateTransitionError(jobId, expectedPreviousState, newState);
  }

  const result = await prisma.job.updateMany({
    where: {
      id: jobId,
      status: expectedPreviousState,
    },
    data: {
      status: newState,
    },
  });

  if (result.count === 0) {
    throw new Error(`Failed to atomically transition job ${jobId} from ${expectedPreviousState} to ${newState}.`);
  }

  return true;
}

/**
 * Marks a job for retry or fails it permanently.
 */
export async function handleJobError(jobId: string, currentState: string, errorMsg: string) {
  const job = await prisma.job.findUnique({ where: { id: jobId } });
  if (!job) return;

  const MAX_RETRIES = 3;
  const newRetryCount = job.retry_count + 1;

  if (newRetryCount > MAX_RETRIES) {
    await prisma.job.updateMany({
      where: { id: jobId, status: currentState },
      data: { status: "FAILED", last_error: errorMsg }
    });
    // Dead-letter it: surfaced for a human instead of silently lost.
    await prisma.deadLetter.create({
      data: {
        task_type: currentState,
        payload: { jobId, state: currentState },
        attempts: newRetryCount,
        last_error: errorMsg,
      },
    }).catch((e) => logger.error('DeadLetter write failed:', { error: e instanceof Error ? e.message : String(e) }));
  } else {
    // Exponential backoff: scoring is cheap and transient, so retry quickly;
    // drafting is expensive and may need a human fix, so back off more.
    const baseSeconds = currentState === 'SCORING' ? 5 : 60;
    const delaySeconds = Math.min(Math.pow(2, newRetryCount) * baseSeconds, 3600);
    const nextRetry = new Date(Date.now() + delaySeconds * 1000);

    await prisma.job.updateMany({
      where: { id: jobId, status: currentState },
      data: { 
        status: "RETRY_PENDING", 
        retry_count: newRetryCount,
        next_retry_at: nextRetry,
        last_error: errorMsg 
      }
    });
  }
}
