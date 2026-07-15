import { api } from './api-client.js';

export type ExternalAgentRunEngine = 'playwright' | 'stagehand' | 'skyvern';

export type ExternalAgentRunStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export type ExternalAgentRunRef = {
  id: string;
  status: ExternalAgentRunStatus;
};

export type ExternalAgentRunLifecycle = {
  create(input: {
    jobKey: string;
    applyTaskId?: string;
    engine: ExternalAgentRunEngine;
    budgetUsd?: number;
    deadlineMs?: number;
  }): Promise<ExternalAgentRunRef>;
  start(input: {
    jobKey: string;
    runId: string;
    externalRunId?: string;
    budgetUsd?: number;
    deadlineMs?: number;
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
  start: async (input) => {
    const { run } = await makeCall<{ run: ExternalAgentRunRef }>('start', input);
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
