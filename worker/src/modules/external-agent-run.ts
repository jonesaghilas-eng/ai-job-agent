import { api } from './api-client.js';
import { createHash } from 'node:crypto';
import type { QueueItem } from './types.js';

export type ExternalAgentRunEngine = 'playwright' | 'stagehand' | 'skyvern';

export type ExternalAgentRunStatus =
  | 'PENDING'
  | 'STARTING'
  | 'RUNNING'
  | 'CREATE_UNCERTAIN'
  | 'UNKNOWN_EXTERNAL_STATE'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type ExternalAgentRunRef = {
  id: string;
  status: ExternalAgentRunStatus;
};

export type ExternalAgentRunLifecycle = {
  create(input: {
    jobKey: string;
    applyTaskId: string;
    engine: ExternalAgentRunEngine;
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
  }): Promise<ExternalAgentRunRef>;
  begin(input: { jobKey: string; runId: string }): Promise<ExternalAgentRunRef>;
  start(input: {
    jobKey: string;
    runId: string;
    externalRunId?: string;
    budgetUsd?: number;
    deadlineMs?: number;
  }): Promise<ExternalAgentRunRef>;
  markUncertain(input: {
    jobKey: string;
    runId: string;
    status: 'CREATE_UNCERTAIN' | 'UNKNOWN_EXTERNAL_STATE';
    error: string;
  }): Promise<ExternalAgentRunRef>;
  heartbeat(input: { jobKey: string; runId: string; costUsd?: number }): Promise<ExternalAgentRunRef>;
  complete(input: {
    jobKey: string;
    runId: string;
    status: 'COMPLETED' | 'FAILED' | 'CANCELLED';
    result?: unknown;
    error?: string;
  }): Promise<ExternalAgentRunRef>;
  cancel(input: { jobKey: string; runId: string }): Promise<ExternalAgentRunRef>;
  shouldCancel(input: { jobKey: string; runId: string }): Promise<boolean>;
  isExpired(input: { jobKey: string; runId: string }): Promise<boolean>;
};

const RELEASE_ID = process.env.NEXUS_RELEASE_ID ?? 'unversioned';
const CONFIG_HASH = process.env.NEXUS_CONFIG_HASH ?? 'UNLOCKED';

export function externalAgentAttemptKey(item: QueueItem, engine: ExternalAgentRunEngine): string | null {
  if (!item.userId
    || !item.applyTaskId
    || !Number.isSafeInteger(item.attemptCount)
    || Number(item.attemptCount) < 1
    || !Number.isSafeInteger(item.cancelEpoch)
    || Number(item.cancelEpoch) < 0) return null;
  return createHash('sha256').update([
    item.userId,
    item.applyTaskId,
    String(item.attemptCount),
    String(item.cancelEpoch),
    engine,
    'EXTERNAL_AGENT_RUN_V1',
  ].join(':')).digest('hex');
}

export function externalAgentRunBinding(
  item: QueueItem,
  engine: ExternalAgentRunEngine,
  attemptKey: string,
  budgetReservationId: string | null,
): Omit<Parameters<ExternalAgentRunLifecycle['create']>[0], 'jobKey' | 'engine' | 'budgetUsd' | 'deadlineMs'> | null {
  const hash = /^[a-f0-9]{64}$/;
  if (!item.applyTaskId
    || !item.workerId
    || !Number.isSafeInteger(item.attemptCount)
    || Number(item.attemptCount) < 1
    || !item.browserFenceToken
    || !item.browserLeaseId
    || !Number.isSafeInteger(item.browserLeaseGeneration)
    || Number(item.browserLeaseGeneration) < 1
    || !Number.isSafeInteger(item.cancelEpoch)
    || Number(item.cancelEpoch) < 0
    || !item.policyHash
    || !hash.test(item.policyHash)
    || !item.factHash
    || !hash.test(item.factHash)
    || (item.documentHash !== null && !hash.test(item.documentHash ?? ''))
    || !hash.test(attemptKey)
    || !RELEASE_ID
    || RELEASE_ID === 'unversioned'
    || !hash.test(CONFIG_HASH)) {
    return null;
  }
  return {
    applyTaskId: item.applyTaskId,
    attemptKey,
    attempt: Number(item.attemptCount),
    workerId: item.workerId,
    leaseToken: item.browserFenceToken,
    browserFence: item.browserLeaseId,
    browserLeaseGeneration: Number(item.browserLeaseGeneration),
    cancelEpoch: Number(item.cancelEpoch),
    policyHash: item.policyHash,
    factHash: item.factHash,
    documentHash: item.documentHash ?? null,
    releaseId: RELEASE_ID,
    configHash: CONFIG_HASH,
    budgetReservationId,
  };
}

function makeCall<T>(action: string, body: Record<string, unknown>): Promise<T> {
  return api<T>('/api/worker/external-agent-runs', {
    method: 'POST',
    body: JSON.stringify({ action, ...body }),
  });
}

export const externalAgentRunLifecycle: ExternalAgentRunLifecycle = {
  create: async (input) => {
    const { run } = await makeCall<{ run: ExternalAgentRunRef }>('create', input);
    return run;
  },
  begin: async (input) => {
    const { run } = await makeCall<{ run: ExternalAgentRunRef }>('begin', input);
    return run;
  },
  start: async (input) => {
    const { run } = await makeCall<{ run: ExternalAgentRunRef }>('start', input);
    return run;
  },
  markUncertain: async (input) => {
    const { run } = await makeCall<{ run: ExternalAgentRunRef }>('mark-uncertain', input);
    return run;
  },
  heartbeat: async (input) => {
    const { run } = await makeCall<{ run: ExternalAgentRunRef }>('heartbeat', input);
    return run;
  },
  complete: async (input) => {
    const { run } = await makeCall<{ run: ExternalAgentRunRef }>('complete', input);
    return run;
  },
  cancel: async (input) => {
    const { run } = await makeCall<{ run: ExternalAgentRunRef }>('cancel', input);
    return run;
  },
  shouldCancel: async (input) => {
    const { shouldCancel } = await makeCall<{ shouldCancel: boolean }>('should-cancel', input);
    return shouldCancel;
  },
  isExpired: async (input) => {
    const { expired } = await makeCall<{ expired: boolean }>('is-expired', input);
    return expired;
  },
};
