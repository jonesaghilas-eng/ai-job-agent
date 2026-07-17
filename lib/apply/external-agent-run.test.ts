import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  createExternalAgentRun,
  beginExternalAgentRun,
  startExternalAgentRun,
  markExternalAgentRunUncertain,
  heartbeatExternalAgentRun,
  completeExternalAgentRun,
  requestCancelExternalAgentRun,
  shouldCancelExternalAgentRun,
  isExternalAgentRunExpired,
  ExternalAgentRunStatus,
} from './external-agent-run';

const originalPrisma = (globalThis as { prisma?: unknown }).prisma;

function mockPrisma(overrides: Record<string, unknown> = {}) {
  const runs = new Map<string, Record<string, unknown>>();
  const matchesRunWhere = (candidate: Record<string, unknown>, where: Record<string, unknown>) => {
    if (where.id && candidate.id !== where.id) return false;
    if (where.user_id && candidate.user_id !== where.user_id) return false;
    const status = where.status as { in?: string[] } | string | undefined;
    if (typeof status === 'string' && candidate.status !== status) return false;
    if (status && typeof status !== 'string' && status.in && !status.in.includes(candidate.status as string)) return false;
    return true;
  };
  const prisma: Record<string, unknown> = {
    applyTask: {
      findFirst: async () => ({ id: 'task-1' }),
    },
    browserLease: {
      findFirst: async () => ({
        id: 'lease-1',
        fence_token: 'lease-token-1',
        generation: 1,
      }),
    },
    budgetReservation: {
      findFirst: async () => ({ id: 'budget-1' }),
      updateMany: async () => ({ count: 1 }),
    },
    externalAgentRun: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: `run-${runs.size + 1}`, ...data, created_at: new Date() };
        runs.set(created.id as string, created);
        return created;
      },
      findUnique: async ({ where }: {
        where: {
          id?: string;
          user_id_engine_attempt_key?: { user_id: string; engine: string; attempt_key: string };
        };
      }) => {
        const run = where.id
          ? runs.get(where.id)
          : [...runs.values()].find((candidate) =>
              candidate.user_id === where.user_id_engine_attempt_key?.user_id
              && candidate.engine === where.user_id_engine_attempt_key?.engine
              && candidate.attempt_key === where.user_id_engine_attempt_key?.attempt_key);
        return run ? { ...run } : null;
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const run = [...runs.values()].find((candidate) => matchesRunWhere(candidate, where));
        return run ? { ...run } : null;
      },
      update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const id = where.id as string;
        if (!id) throw new Error('missing id');
        const existing = runs.get(id);
        if (!existing) throw new Error('not found');
        const statusFilter = where.status as { in?: string[]; not?: string } | undefined;
        if (statusFilter?.in && !statusFilter.in.includes(existing.status as string)) {
          throw new Error('status mismatch');
        }
        if (statusFilter?.not && existing.status === statusFilter.not) {
          throw new Error('status already terminal');
        }
        const alternatives = where.OR as Array<{ external_run_id?: string | null }> | undefined;
        if (alternatives && !alternatives.some((candidate) =>
          candidate.external_run_id === (existing.external_run_id ?? null))) {
          throw new Error('external run id mismatch');
        }
        const costIncrement = (data.cost_usd as { increment?: number } | undefined)?.increment;
        if (typeof costIncrement === 'number') {
          data.cost_usd = (Number(existing.cost_usd) || 0) + costIncrement;
        }
        const updated = { ...existing, ...data, id, updated_at: new Date() };
        runs.set(id, updated);
        return updated;
      },
      ...overrides,
    },
  };
  prisma.$transaction = async (callback: (tx: typeof prisma) => Promise<unknown>) => callback(prisma);
  (globalThis as { prisma?: unknown }).prisma = prisma;
  return { runs };
}

function createInput(
  overrides: Partial<Parameters<typeof createExternalAgentRun>[0]> = {},
): Parameters<typeof createExternalAgentRun>[0] {
  return {
    userId: 'user-1',
    applyTaskId: 'task-1',
    jobKey: 'job-1',
    engine: 'stagehand' as const,
    attemptKey: '1'.repeat(64),
    attempt: 1,
    workerId: 'worker-1',
    leaseToken: 'lease-token-1',
    browserFence: 'lease-1',
    browserLeaseGeneration: 1,
    cancelEpoch: 0,
    policyHash: 'a'.repeat(64),
    factHash: 'b'.repeat(64),
    documentHash: null,
    releaseId: 'nexus-test-release',
    configHash: 'c'.repeat(64),
    budgetReservationId: null,
    budgetUsd: 0,
    deadlineMs: 120_000,
    ...overrides,
  };
}

after(() => {
  (globalThis as { prisma?: unknown }).prisma = originalPrisma;
});

describe('ExternalAgentRun lifecycle', () => {
  beforeEach(() => {
    mockPrisma();
  });

  it('creates a pending run with a deadline', async () => {
    const run = await createExternalAgentRun(createInput({
      budgetUsd: 0.005,
      budgetReservationId: 'budget-1',
      deadlineMs: 60_000,
    }));
    assert.equal(run.status, ExternalAgentRunStatus.PENDING);
    assert.equal(run.engine, 'stagehand');
    assert.equal(run.budget_usd, 0.005);
    assert.equal(run.user_id, 'user-1');
    assert.equal(run.attempt_key, '1'.repeat(64));
    assert.equal(run.worker_id, 'worker-1');
    assert.equal(run.fence_snapshot, 'lease-1');
    assert.equal(run.fence_generation, 1);
    assert.equal(run.cancel_epoch, 0);
    assert.equal(run.release_id, 'nexus-test-release');
    assert.equal(run.config_hash, 'c'.repeat(64));
    assert.ok(run.deadline_at && run.deadline_at.getTime() > Date.now());
  });

  it('starts the run and sets external id and heartbeat', async () => {
    const created = await createExternalAgentRun(createInput({
      engine: 'skyvern',
      attemptKey: '2'.repeat(64),
      budgetUsd: 0.005,
      budgetReservationId: 'budget-1',
    }));
    const started = await startExternalAgentRun(created.id, {
      externalRunId: 'skyvern-123',
      budgetUsd: 0.005,
    });
    assert.equal(started?.status, ExternalAgentRunStatus.RUNNING);
    assert.equal(started?.external_run_id, 'skyvern-123');
    assert.equal(started?.budget_usd, 0.005);
    assert.ok(started?.heartbeat_at);
  });

  it('persists STARTING before provider create and CREATE_UNCERTAIN on an ambiguous response', async () => {
    const created = await createExternalAgentRun(createInput({
      engine: 'skyvern',
      attemptKey: 'a'.repeat(64),
    }));
    const beginning = await beginExternalAgentRun(created.id);
    assert.equal(beginning?.status, ExternalAgentRunStatus.STARTING);
    const uncertain = await markExternalAgentRunUncertain(
      created.id,
      'CREATE_UNCERTAIN',
      'provider create timed out',
    );
    assert.equal(uncertain?.status, ExternalAgentRunStatus.CREATE_UNCERTAIN);
    assert.equal(uncertain?.completed_at, undefined);
  });

  it('holds the linked budget reservation indefinitely while provider outcome is unknown', async () => {
    let heldUntil: Date | null = null;
    const mocked = mockPrisma();
    (globalThis as {
      prisma?: {
        budgetReservation: {
          findFirst: () => Promise<{ id: string }>;
          updateMany: (args: { data: { expires_at: Date } }) => Promise<{ count: number }>;
        };
      };
    }).prisma!.budgetReservation = {
      findFirst: async () => ({ id: 'budget-1' }),
      updateMany: async ({ data }) => {
        heldUntil = data.expires_at;
        return { count: 1 };
      },
    };
    const created = await createExternalAgentRun(createInput({
      engine: 'skyvern',
      attemptKey: 'f'.repeat(64),
      budgetUsd: 0.005,
      budgetReservationId: 'budget-1',
    }));
    await beginExternalAgentRun(created.id);
    const uncertain = await markExternalAgentRunUncertain(
      created.id,
      'UNKNOWN_EXTERNAL_STATE',
      'provider stopped answering',
    );
    assert.equal(uncertain?.status, ExternalAgentRunStatus.UNKNOWN_EXTERNAL_STATE);
    assert.equal((heldUntil as Date | null)?.toISOString(), '9999-12-31T23:59:59.999Z');
    assert.equal(mocked.runs.get(created.id)?.status, ExternalAgentRunStatus.UNKNOWN_EXTERNAL_STATE);
  });

  it('recovers CREATE_UNCERTAIN only by binding a known provider run id', async () => {
    const created = await createExternalAgentRun(createInput({
      engine: 'skyvern',
      attemptKey: 'b'.repeat(64),
    }));
    await beginExternalAgentRun(created.id);
    await markExternalAgentRunUncertain(
      created.id,
      'CREATE_UNCERTAIN',
      'provider create timed out',
    );

    const missingProviderId = await startExternalAgentRun(created.id);
    assert.equal(missingProviderId, null);

    const recovered = await startExternalAgentRun(created.id, {
      externalRunId: 'skyvern-run-1',
    });
    assert.equal(recovered?.status, ExternalAgentRunStatus.RUNNING);
    assert.equal(recovered?.external_run_id, 'skyvern-run-1');

    const conflicting = await startExternalAgentRun(created.id, {
      externalRunId: 'skyvern-run-2',
    });
    assert.equal(conflicting, null);
  });

  it('does not start a run that is already terminal', async () => {
    const created = await createExternalAgentRun(createInput({
      engine: 'playwright',
      attemptKey: '3'.repeat(64),
    }));
    await completeExternalAgentRun(created.id, 'COMPLETED');
    const started = await startExternalAgentRun(created.id, { externalRunId: 'x' });
    assert.equal(started, null);
  });

  it('increments cost and heartbeat on heartbeat', async () => {
    const created = await createExternalAgentRun(createInput({
      attemptKey: '4'.repeat(64),
      budgetUsd: 0.005,
      budgetReservationId: 'budget-1',
    }));
    await startExternalAgentRun(created.id, { budgetUsd: 0.005 });
    await heartbeatExternalAgentRun(created.id, 0.002);
    const run = await heartbeatExternalAgentRun(created.id, 0.003);
    assert.equal(run?.cost_usd, 0.005);
  });

  it('cannot enlarge its persisted budget at start or heartbeat', async () => {
    const created = await createExternalAgentRun(createInput({
      attemptKey: 'e'.repeat(64),
      budgetUsd: 0.002,
      budgetReservationId: 'budget-1',
    }));
    assert.equal(await startExternalAgentRun(created.id, { budgetUsd: 0.005 }), null);
    await startExternalAgentRun(created.id, { budgetUsd: 0.002 });
    assert.equal(await heartbeatExternalAgentRun(created.id, 0.003), null);
  });

  it('records completion with result and error', async () => {
    const created = await createExternalAgentRun(createInput({
      engine: 'skyvern',
      attemptKey: '5'.repeat(64),
    }));
    await startExternalAgentRun(created.id, {});
    const completed = await completeExternalAgentRun(created.id, 'FAILED', { attempts: 1 }, 'timeout');
    assert.equal(completed?.status, ExternalAgentRunStatus.FAILED);
    assert.equal(completed?.error, 'timeout');
    assert.equal((completed?.result_json as { attempts: number }).attempts, 1);
    assert.ok(completed?.completed_at);
  });

  it('keeps terminal states immutable', async () => {
    const created = await createExternalAgentRun(createInput({
      attemptKey: 'd'.repeat(64),
    }));
    await completeExternalAgentRun(created.id, 'FAILED', undefined, 'first failure');
    const second = await completeExternalAgentRun(created.id, 'COMPLETED');
    assert.equal(second, null);
  });

  it('requests cancellation and returns true for cancel checks', async () => {
    const created = await createExternalAgentRun(createInput({
      engine: 'playwright',
      attemptKey: '6'.repeat(64),
    }));
    await startExternalAgentRun(created.id, {});
    await requestCancelExternalAgentRun(created.id);
    const shouldCancel = await shouldCancelExternalAgentRun(created.id);
    assert.equal(shouldCancel, true);
  });

  it('reports expired when deadline is in the past', async () => {
    const created = await createExternalAgentRun(createInput({
      attemptKey: '7'.repeat(64),
      now: new Date(Date.now() - 240_000),
      deadlineMs: 1,
    }));
    const expired = await isExternalAgentRunExpired(created.id);
    assert.equal(expired, true);
  });

  it('returns the same durable row for a repeated provider attempt key', async () => {
    const input = createInput({ attemptKey: '8'.repeat(64) });
    const first = await createExternalAgentRun(input);
    const second = await createExternalAgentRun(input);
    assert.equal(second.id, first.id);
  });

  it('fails closed when task or browser fencing is stale', async () => {
    mockPrisma({ findUnique: async () => null });
    (globalThis as {
      prisma?: {
        applyTask?: { findFirst: () => Promise<null> };
      };
    }).prisma!.applyTask = { findFirst: async () => null };
    await assert.rejects(
      createExternalAgentRun(createInput({ attemptKey: '9'.repeat(64) })),
      /STALE_EXTERNAL_AGENT_RUN_BINDING/,
    );
  });
});
