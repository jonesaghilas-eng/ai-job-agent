import { prisma } from '../db';
import { Prisma } from '@prisma/client';
import type { ExternalAgentRun } from '@prisma/client';
import { createHash } from 'node:crypto';

/**
 * Durable execution record for every external browser agent invocation
 * (Stagehand, Skyvern, or any future engine). The row is created before the
 * provider starts, tracks heartbeat, deadline, budget and cancel status, and
 * enforces an exact-once execution record per call.
 */

export const ExternalAgentRunStatus = {
  PENDING: 'PENDING',
  STARTING: 'STARTING',
  RUNNING: 'RUNNING',
  CREATE_UNCERTAIN: 'CREATE_UNCERTAIN',
  UNKNOWN_EXTERNAL_STATE: 'UNKNOWN_EXTERNAL_STATE',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
} as const;

export type ExternalAgentRunStatus =
  (typeof ExternalAgentRunStatus)[keyof typeof ExternalAgentRunStatus];

export interface CreateExternalAgentRunInput {
  userId: string;
  applyTaskId: string;
  jobKey: string;
  engine: 'playwright' | 'stagehand' | 'skyvern';
  attemptKey: string;
  attempt: number;
  workerId: string;
  leaseToken: string;
  browserFence: string;
  browserLeaseGeneration: number;
  cancelEpoch: number;
  policyHash: string;
  factHash: string;
  documentHash: string | null;
  releaseId: string;
  configHash: string;
  budgetReservationId: string | null;
  budgetUsd: number;
  deadlineMs?: number;
  now?: Date;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function leaseSnapshot(token: string, generation: number): string {
  return `v1:${generation}:${sha256(token)}`;
}

function validHash(value: string | null): boolean {
  return value === null || /^[a-f0-9]{64}$/.test(value);
}

function samePersistedBinding(run: ExternalAgentRun, input: CreateExternalAgentRunInput): boolean {
  return run.user_id === input.userId
    && run.apply_task_id === input.applyTaskId
    && run.job_key === input.jobKey
    && run.attempt_key === input.attemptKey
    && run.engine === input.engine
    && run.worker_id === input.workerId
    && run.lease_snapshot === leaseSnapshot(input.leaseToken, input.browserLeaseGeneration)
    && run.fence_snapshot === input.browserFence
    && run.fence_generation === input.browserLeaseGeneration
    && run.cancel_epoch === input.cancelEpoch
    && run.policy_hash === input.policyHash
    && run.fact_hash === input.factHash
    && run.document_hash === input.documentHash
    && run.release_id === input.releaseId
    && run.config_hash === input.configHash
    && run.budget_reservation_id === input.budgetReservationId
    && run.budget_usd === input.budgetUsd;
}

async function hasActiveExternalAgentAuthority(
  run: ExternalAgentRun,
  now = new Date(),
): Promise<boolean> {
  if (!run.apply_task_id
    || !run.worker_id
    || !run.fence_snapshot
    || !run.lease_snapshot
    || !Number.isSafeInteger(run.fence_generation)
    || Number(run.fence_generation) < 1) return false;
  const [task, browserLease, reservation] = await Promise.all([
    prisma.applyTask.findFirst({
      where: {
        id: run.apply_task_id,
        user_id: run.user_id,
        job_id: run.job_key,
        status: 'BROWSER_RUNNING',
        worker_id: run.worker_id,
        cancel_epoch: run.cancel_epoch,
        lease_until: { gt: now },
        OR: [
          { applyRun: { autopilot_run_id: null } },
          { applyRun: { autopilotRun: { status: 'RUNNING' } } },
        ],
      },
      select: { id: true },
    }),
    prisma.browserLease.findFirst({
      where: {
        id: run.fence_snapshot,
        user_id: run.user_id,
        owner_task_id: run.apply_task_id,
        status: 'ACTIVE',
        generation: Number(run.fence_generation),
        lease_until: { gt: now },
      },
      select: { fence_token: true, generation: true },
    }),
    run.budget_usd > 0 && run.budget_reservation_id
      ? prisma.budgetReservation.findFirst({
          where: {
            id: run.budget_reservation_id,
            user_id: run.user_id,
            status: 'RESERVED',
            expires_at: { gt: now },
            max_usd: { gte: run.budget_usd },
          },
          select: { id: true },
        })
      : Promise.resolve(run.budget_usd === 0 ? { id: 'NO_BUDGET_REQUIRED' } : null),
  ]);
  return Boolean(
    task
    && browserLease
    && leaseSnapshot(browserLease.fence_token, browserLease.generation) === run.lease_snapshot
    && reservation,
  );
}

export async function createExternalAgentRun(
  input: CreateExternalAgentRunInput,
): Promise<ExternalAgentRun> {
  const now = input.now ?? new Date();
  const deadlineMs = input.deadlineMs ?? 120_000;
  if (!input.userId
    || !input.applyTaskId
    || !input.jobKey
    || !input.workerId
    || !input.leaseToken
    || !input.browserFence
    || !/^[a-f0-9]{64}$/.test(input.attemptKey)
    || !Number.isSafeInteger(input.attempt)
    || input.attempt < 1
    || !Number.isSafeInteger(input.browserLeaseGeneration)
    || input.browserLeaseGeneration < 1
    || !Number.isSafeInteger(input.cancelEpoch)
    || input.cancelEpoch < 0
    || !validHash(input.policyHash)
    || !validHash(input.factHash)
    || !validHash(input.documentHash)
    || !input.releaseId
    || input.releaseId === 'unversioned'
    || !/^[a-f0-9]{64}$/.test(input.configHash)
    || !Number.isFinite(input.budgetUsd)
    || input.budgetUsd < 0
    || input.budgetUsd > 0.005
    || !Number.isFinite(deadlineMs)
    || deadlineMs <= 0
    || deadlineMs > 20 * 60_000
    || (input.budgetUsd > 0 && !input.budgetReservationId)
    || (input.budgetUsd === 0 && input.budgetReservationId !== null)) {
    throw new Error('INVALID_EXTERNAL_AGENT_RUN_BINDING');
  }

  const [task, browserLease, reservation] = await Promise.all([
    prisma.applyTask.findFirst({
      where: {
        id: input.applyTaskId,
        user_id: input.userId,
        job_id: input.jobKey,
        status: 'BROWSER_RUNNING',
        worker_id: input.workerId,
        attempt_count: input.attempt,
        cancel_epoch: input.cancelEpoch,
        lease_until: { gt: now },
      },
      select: { id: true },
    }),
    prisma.browserLease.findFirst({
      where: {
        id: input.browserFence,
        user_id: input.userId,
        owner_task_id: input.applyTaskId,
        status: 'ACTIVE',
        fence_token: input.leaseToken,
        generation: input.browserLeaseGeneration,
        lease_until: { gt: now },
      },
      select: { id: true },
    }),
    input.budgetReservationId
      ? prisma.budgetReservation.findFirst({
          where: {
            id: input.budgetReservationId,
            user_id: input.userId,
            status: 'RESERVED',
            expires_at: { gt: now },
            max_usd: { gte: input.budgetUsd },
          },
          select: { id: true },
        })
      : Promise.resolve(null),
  ]);
  if (!task || !browserLease || (input.budgetReservationId && !reservation)) {
    throw new Error('STALE_EXTERNAL_AGENT_RUN_BINDING');
  }

  const existing = await prisma.externalAgentRun.findUnique({
    where: {
      user_id_engine_attempt_key: {
        user_id: input.userId,
        engine: input.engine,
        attempt_key: input.attemptKey,
      },
    },
  });
  if (existing) {
    if (!samePersistedBinding(existing, input)) throw new Error('EXTERNAL_AGENT_ATTEMPT_KEY_COLLISION');
    return existing;
  }

  const data: Prisma.ExternalAgentRunUncheckedCreateInput = {
    user_id: input.userId,
    apply_task_id: input.applyTaskId,
    job_key: input.jobKey,
    attempt_key: input.attemptKey,
    engine: input.engine,
    worker_id: input.workerId,
    lease_snapshot: leaseSnapshot(input.leaseToken, input.browserLeaseGeneration),
    fence_snapshot: input.browserFence,
    fence_generation: input.browserLeaseGeneration,
    cancel_epoch: input.cancelEpoch,
    policy_hash: input.policyHash,
    fact_hash: input.factHash,
    document_hash: input.documentHash,
    release_id: input.releaseId,
    config_hash: input.configHash,
    budget_reservation_id: input.budgetReservationId,
    budget_usd: input.budgetUsd,
    cost_usd: 0,
    deadline_at: new Date(now.getTime() + deadlineMs),
    status: ExternalAgentRunStatus.PENDING,
  };
  try {
    return await prisma.externalAgentRun.create({ data });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    const raced = await prisma.externalAgentRun.findUnique({
      where: {
        user_id_engine_attempt_key: {
          user_id: input.userId,
          engine: input.engine,
          attempt_key: input.attemptKey,
        },
      },
    });
    if (!raced || !samePersistedBinding(raced, input)) throw new Error('EXTERNAL_AGENT_ATTEMPT_KEY_COLLISION');
    return raced;
  }
}

export interface StartExternalAgentRunInput {
  userId?: string;
  externalRunId?: string;
  budgetUsd?: number;
  deadlineMs?: number;
  now?: Date;
}

export async function beginExternalAgentRun(
  id: string,
  userId?: string,
  now = new Date(),
): Promise<ExternalAgentRun | null> {
  const existing = await prisma.externalAgentRun.findFirst({
    where: { id, user_id: userId },
  });
  if (!existing || !(await hasActiveExternalAgentAuthority(existing, now))) return null;
  try {
    return await prisma.externalAgentRun.update({
      where: {
        id,
        user_id: userId,
        status: { in: [ExternalAgentRunStatus.PENDING, ExternalAgentRunStatus.STARTING] },
      },
      data: {
        status: ExternalAgentRunStatus.STARTING,
        heartbeat_at: now,
      },
    });
  } catch {
    return null;
  }
}

export async function startExternalAgentRun(
  id: string,
  input: StartExternalAgentRunInput = {},
): Promise<ExternalAgentRun | null> {
  const now = input.now ?? new Date();
  const startableStatuses = input.externalRunId
    ? [
        ExternalAgentRunStatus.PENDING,
        ExternalAgentRunStatus.STARTING,
        ExternalAgentRunStatus.RUNNING,
        ExternalAgentRunStatus.CREATE_UNCERTAIN,
        ExternalAgentRunStatus.UNKNOWN_EXTERNAL_STATE,
      ]
    : [
        ExternalAgentRunStatus.PENDING,
        ExternalAgentRunStatus.STARTING,
        ExternalAgentRunStatus.RUNNING,
      ];
  const existing = await prisma.externalAgentRun.findFirst({
    where: { id, user_id: input.userId, status: { in: startableStatuses } },
  });
  // Budget and deadline are part of the durable pre-provider binding. A start
  // acknowledgement may repeat them, but must never enlarge either authority.
  if (
    (input.budgetUsd !== undefined
      && (!Number.isFinite(input.budgetUsd) || input.budgetUsd !== existing?.budget_usd))
    || (input.deadlineMs !== undefined
      && (!Number.isFinite(input.deadlineMs) || input.deadlineMs <= 0 || input.deadlineMs > 20 * 60_000))
  ) return null;
  if (!existing || !(await hasActiveExternalAgentAuthority(existing, now))) return null;
  try {
    return await prisma.externalAgentRun.update({
      where: {
        id,
        user_id: input.userId,
        status: { in: startableStatuses },
        ...(input.externalRunId
          ? {
              OR: [
                { external_run_id: null },
                { external_run_id: input.externalRunId },
              ],
            }
          : {}),
      },
      data: {
        status: ExternalAgentRunStatus.RUNNING,
        external_run_id: input.externalRunId,
        heartbeat_at: now,
      },
    });
  } catch {
    return null;
  }
}

export async function markExternalAgentRunUncertain(
  id: string,
  status: 'CREATE_UNCERTAIN' | 'UNKNOWN_EXTERNAL_STATE',
  error: string,
  userId?: string,
): Promise<ExternalAgentRun | null> {
  try {
    return await prisma.$transaction(async (tx) => {
      const run = await tx.externalAgentRun.update({
        where: {
          id,
          user_id: userId,
          status: {
            in: [
              ExternalAgentRunStatus.PENDING,
              ExternalAgentRunStatus.STARTING,
              ExternalAgentRunStatus.RUNNING,
              ExternalAgentRunStatus.CREATE_UNCERTAIN,
              ExternalAgentRunStatus.UNKNOWN_EXTERNAL_STATE,
            ],
          },
        },
        data: {
          status,
          error: error.slice(0, 2_000),
          heartbeat_at: new Date(),
        },
      });
      if (run.budget_reservation_id) {
        const held = await tx.budgetReservation.updateMany({
          where: {
            id: run.budget_reservation_id,
            user_id: run.user_id,
            status: 'RESERVED',
          },
          // An unknown provider outcome has no safe automatic expiry. Operator
          // reconciliation or a provider-confirmed terminal result must settle it.
          data: { expires_at: new Date('9999-12-31T23:59:59.999Z') },
        });
        if (held.count !== 1) throw new Error('UNCERTAIN_EXTERNAL_RUN_BUDGET_HOLD_LOST');
      }
      return run;
    });
  } catch {
    return null;
  }
}

export async function heartbeatExternalAgentRun(
  id: string,
  costUsd = 0,
  now?: Date,
  userId?: string,
): Promise<ExternalAgentRun | null> {
  const heartbeatAt = now ?? new Date();
  if (!Number.isFinite(costUsd) || costUsd < 0) return null;
  const existing = await prisma.externalAgentRun.findFirst({
    where: {
      id,
      user_id: userId,
      status: { in: [ExternalAgentRunStatus.STARTING, ExternalAgentRunStatus.RUNNING] },
    },
  });
  if (!existing || existing.cost_usd + costUsd > existing.budget_usd) return null;
  if (!existing || !(await hasActiveExternalAgentAuthority(existing, heartbeatAt))) return null;
  try {
    return await prisma.$transaction(async (tx) => {
      const run = await tx.externalAgentRun.update({
        where: {
          id,
          user_id: userId,
          status: { in: [ExternalAgentRunStatus.STARTING, ExternalAgentRunStatus.RUNNING] },
        },
        data: {
          heartbeat_at: heartbeatAt,
          cost_usd: { increment: costUsd },
        },
      });
      if (run.budget_usd > 0) {
        if (!run.budget_reservation_id) throw new Error('EXTERNAL_RUN_BUDGET_RESERVATION_MISSING');
        const renewed = await tx.budgetReservation.updateMany({
          where: {
            id: run.budget_reservation_id,
            user_id: run.user_id,
            status: 'RESERVED',
            expires_at: { gt: heartbeatAt },
          },
          data: { expires_at: new Date(heartbeatAt.getTime() + 10 * 60_000) },
        });
        if (renewed.count !== 1) throw new Error('EXTERNAL_RUN_BUDGET_RESERVATION_LOST');
      }
      return run;
    });
  } catch {
    return null;
  }
}

export async function completeExternalAgentRun(
  id: string,
  status: 'COMPLETED' | 'FAILED' | 'CANCELLED',
  result?: Prisma.InputJsonValue,
  error?: string,
  userId?: string,
): Promise<ExternalAgentRun | null> {
  try {
    return await prisma.externalAgentRun.update({
      where: {
        id,
        user_id: userId,
        status: {
          in: [
            ExternalAgentRunStatus.PENDING,
            ExternalAgentRunStatus.STARTING,
            ExternalAgentRunStatus.RUNNING,
            ExternalAgentRunStatus.CREATE_UNCERTAIN,
            ExternalAgentRunStatus.UNKNOWN_EXTERNAL_STATE,
          ],
        },
      },
      data: {
        status,
        result_json: result ?? Prisma.JsonNull,
        error: error ?? null,
        completed_at: new Date(),
      },
    });
  } catch {
    return null;
  }
}

export async function requestCancelExternalAgentRun(
  id: string,
  userId?: string,
): Promise<ExternalAgentRun | null> {
  try {
    return await prisma.externalAgentRun.update({
      where: {
        id,
        user_id: userId,
        status: {
          in: [
            ExternalAgentRunStatus.PENDING,
            ExternalAgentRunStatus.STARTING,
            ExternalAgentRunStatus.RUNNING,
            ExternalAgentRunStatus.CREATE_UNCERTAIN,
            ExternalAgentRunStatus.UNKNOWN_EXTERNAL_STATE,
          ],
        },
      },
      data: { cancel_requested: true },
    });
  } catch {
    return null;
  }
}

export async function shouldCancelExternalAgentRun(id: string, userId?: string): Promise<boolean> {
  const run = await prisma.externalAgentRun.findUnique({
    where: { id, user_id: userId },
  });
  if (!run) return true;
  if (([
    ExternalAgentRunStatus.CREATE_UNCERTAIN,
    ExternalAgentRunStatus.UNKNOWN_EXTERNAL_STATE,
    ExternalAgentRunStatus.COMPLETED,
    ExternalAgentRunStatus.FAILED,
    ExternalAgentRunStatus.CANCELLED,
  ] as string[]).includes(run.status)) return true;
  if (run.cancel_requested) return true;
  if (run.deadline_at && run.deadline_at.getTime() <= Date.now()) return true;
  return !(await hasActiveExternalAgentAuthority(run));
}

export async function isExternalAgentRunExpired(id: string, userId?: string): Promise<boolean> {
  const run = await prisma.externalAgentRun.findUnique({
    where: { id, user_id: userId },
    select: { deadline_at: true },
  });
  if (!run?.deadline_at) return false;
  return run.deadline_at.getTime() <= Date.now();
}
