import { prisma } from '../db';
import { Prisma } from '@prisma/client';
import type { ExternalAgentRun } from '@prisma/client';

/**
 * Durable execution record for every external browser agent invocation
 * (Stagehand, Skyvern, or any future engine). The row is created before the
 * provider starts, tracks heartbeat, deadline, budget and cancel status, and
 * enforces an exact-once execution record per call.
 */

export const ExternalAgentRunStatus = {
  PENDING: 'PENDING',
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
} as const;

export type ExternalAgentRunStatus =
  (typeof ExternalAgentRunStatus)[keyof typeof ExternalAgentRunStatus];

export interface CreateExternalAgentRunInput {
  userId: string;
  applyTaskId?: string;
  jobKey: string;
  engine: 'playwright' | 'stagehand' | 'skyvern';
  budgetUsd?: number;
  deadlineMs?: number;
  now?: Date;
}

export async function createExternalAgentRun(
  input: CreateExternalAgentRunInput,
): Promise<ExternalAgentRun> {
  const now = input.now ?? new Date();
  const deadlineMs = input.deadlineMs ?? 120_000;
  return prisma.externalAgentRun.create({
    data: {
      user_id: input.userId,
      apply_task_id: input.applyTaskId,
      job_key: input.jobKey,
      engine: input.engine,
      budget_usd: input.budgetUsd ?? 0,
      deadline_at: new Date(now.getTime() + deadlineMs),
      status: ExternalAgentRunStatus.PENDING,
    },
  });
}

export interface StartExternalAgentRunInput {
  userId?: string;
  externalRunId?: string;
  budgetUsd?: number;
  deadlineMs?: number;
  now?: Date;
}

export async function startExternalAgentRun(
  id: string,
  input: StartExternalAgentRunInput = {},
): Promise<ExternalAgentRun | null> {
  const now = input.now ?? new Date();
  try {
    return await prisma.externalAgentRun.update({
      where: { id, user_id: input.userId, status: { in: [ExternalAgentRunStatus.PENDING, ExternalAgentRunStatus.RUNNING] } },
      data: {
        status: ExternalAgentRunStatus.RUNNING,
        external_run_id: input.externalRunId,
        budget_usd: input.budgetUsd,
        deadline_at: input.deadlineMs ? new Date(now.getTime() + input.deadlineMs) : undefined,
        heartbeat_at: now,
      },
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
  try {
    return await prisma.externalAgentRun.update({
      where: { id, user_id: userId },
      data: {
        heartbeat_at: now ?? new Date(),
        cost_usd: { increment: costUsd },
      },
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
      where: { id, user_id: userId, status: { not: 'COMPLETED' } },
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
      where: { id, user_id: userId, status: { in: [ExternalAgentRunStatus.PENDING, ExternalAgentRunStatus.RUNNING] } },
      data: { cancel_requested: true },
    });
  } catch {
    return null;
  }
}

export async function shouldCancelExternalAgentRun(id: string, userId?: string): Promise<boolean> {
  const run = await prisma.externalAgentRun.findUnique({
    where: { id, user_id: userId },
    select: { cancel_requested: true, status: true, deadline_at: true },
  });
  if (!run) return true;
  if (run.status === ExternalAgentRunStatus.CANCELLED) return true;
  if (run.cancel_requested) return true;
  if (run.deadline_at && run.deadline_at.getTime() <= Date.now()) return true;
  return false;
}

export async function isExternalAgentRunExpired(id: string, userId?: string): Promise<boolean> {
  const run = await prisma.externalAgentRun.findUnique({
    where: { id, user_id: userId },
    select: { deadline_at: true },
  });
  if (!run?.deadline_at) return false;
  return run.deadline_at.getTime() <= Date.now();
}
