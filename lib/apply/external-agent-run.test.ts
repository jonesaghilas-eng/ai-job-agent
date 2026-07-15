import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  createExternalAgentRun,
  startExternalAgentRun,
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
  const prisma = {
    externalAgentRun: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const created = { id: `run-${runs.size + 1}`, ...data, created_at: new Date() };
        runs.set(created.id as string, created);
        return created;
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const run = runs.get(where.id);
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
  (globalThis as { prisma?: unknown }).prisma = prisma;
  return { runs };
}

after(() => {
  (globalThis as { prisma?: unknown }).prisma = originalPrisma;
});

describe('ExternalAgentRun lifecycle', () => {
  beforeEach(() => {
    mockPrisma();
  });

  it('creates a pending run with a deadline', async () => {
    const run = await createExternalAgentRun({
      userId: 'user-1',
      applyTaskId: 'task-1',
      jobKey: 'job-1',
      engine: 'stagehand',
      budgetUsd: 0.01,
      deadlineMs: 60_000,
    });
    assert.equal(run.status, ExternalAgentRunStatus.PENDING);
    assert.equal(run.engine, 'stagehand');
    assert.equal(run.budget_usd, 0.01);
    assert.equal(run.user_id, 'user-1');
    assert.ok(run.deadline_at && run.deadline_at.getTime() > Date.now());
  });

  it('starts the run and sets external id and heartbeat', async () => {
    const created = await createExternalAgentRun({
      userId: 'user-1',
      jobKey: 'job-1',
      engine: 'skyvern',
      deadlineMs: 120_000,
    });
    const started = await startExternalAgentRun(created.id, {
      externalRunId: 'skyvern-123',
      budgetUsd: 0.005,
    });
    assert.equal(started?.status, ExternalAgentRunStatus.RUNNING);
    assert.equal(started?.external_run_id, 'skyvern-123');
    assert.equal(started?.budget_usd, 0.005);
    assert.ok(started?.heartbeat_at);
  });

  it('does not start a run that is already terminal', async () => {
    const created = await createExternalAgentRun({
      userId: 'user-1',
      jobKey: 'job-1',
      engine: 'playwright',
    });
    await completeExternalAgentRun(created.id, 'COMPLETED');
    const started = await startExternalAgentRun(created.id, { externalRunId: 'x' });
    assert.equal(started, null);
  });

  it('increments cost and heartbeat on heartbeat', async () => {
    const created = await createExternalAgentRun({
      userId: 'user-1',
      jobKey: 'job-1',
      engine: 'stagehand',
      deadlineMs: 120_000,
    });
    await startExternalAgentRun(created.id, {});
    await heartbeatExternalAgentRun(created.id, 0.002);
    const run = await heartbeatExternalAgentRun(created.id, 0.003);
    assert.equal(run?.cost_usd, 0.005);
  });

  it('records completion with result and error', async () => {
    const created = await createExternalAgentRun({
      userId: 'user-1',
      jobKey: 'job-1',
      engine: 'skyvern',
    });
    await startExternalAgentRun(created.id, {});
    const completed = await completeExternalAgentRun(created.id, 'FAILED', { attempts: 1 }, 'timeout');
    assert.equal(completed?.status, ExternalAgentRunStatus.FAILED);
    assert.equal(completed?.error, 'timeout');
    assert.equal((completed?.result_json as { attempts: number }).attempts, 1);
    assert.ok(completed?.completed_at);
  });

  it('requests cancellation and returns true for cancel checks', async () => {
    const created = await createExternalAgentRun({
      userId: 'user-1',
      jobKey: 'job-1',
      engine: 'playwright',
    });
    await startExternalAgentRun(created.id, {});
    await requestCancelExternalAgentRun(created.id);
    const shouldCancel = await shouldCancelExternalAgentRun(created.id);
    assert.equal(shouldCancel, true);
  });

  it('reports expired when deadline is in the past', async () => {
    const created = await createExternalAgentRun({
      userId: 'user-1',
      jobKey: 'job-1',
      engine: 'stagehand',
      deadlineMs: -1,
    });
    const expired = await isExternalAgentRunExpired(created.id);
    assert.equal(expired, true);
  });
});
