import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import { logger } from './logger';
import { recordCost } from './budget';

const originalPrisma = (globalThis as { prisma?: unknown }).prisma;

type LogCapture = {
  info: unknown[];
  warn: unknown[];
  error: unknown[];
};

function captureLogs(): LogCapture {
  const captured: LogCapture = { info: [], warn: [], error: [] };
  logger.info = (input: unknown) => { captured.info.push(input); };
  logger.warn = (input: unknown) => { captured.warn.push(input); };
  logger.error = (input: unknown) => { captured.error.push(input); };
  return captured;
}

function restoreLogs(): void {
  // The logger object is mutated by tests; restoring the file methods is not
  // required because the logger is re-created on module load, but we keep the
  // original references as best-effort.
  logger.info = () => { /* no-op for tests */ };
  logger.warn = () => { /* no-op for tests */ };
  logger.error = () => { /* no-op for tests */ };
}

after(() => {
  (globalThis as { prisma?: unknown }).prisma = originalPrisma;
});

describe('recordCost', () => {
  beforeEach(() => {
    captureLogs();
  });

  after(() => {
    restoreLogs();
  });

  it('records a RunCost and returns ok:true with the USD amount', async () => {
    const runCostCalls: unknown[] = [];
    (globalThis as { prisma?: unknown }).prisma = {
      runCost: {
        create: async (args: { data: Record<string, unknown> }) => {
          runCostCalls.push(args);
          return { id: 'rc-1' };
        },
      },
    };

    const result = await recordCost({
      runId: 'run-1',
      node: 'TEST_NODE',
      model: 'gpt-4o',
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.usd, 2.5);
    assert.strictEqual(runCostCalls.length, 1);
    const createArgs = runCostCalls[0] as { data: Record<string, unknown> };
    assert.strictEqual(createArgs.data.run_id, 'run-1');
    assert.strictEqual(createArgs.data.node, 'TEST_NODE');
    assert.strictEqual(createArgs.data.model, 'gpt-4o');
    assert.strictEqual(createArgs.data.usd, 2.5);
  });

  it('returns ok:false with usd and error when RunCost creation fails', async () => {
    const dbError = new Error('database is down');
    (globalThis as { prisma?: unknown }).prisma = {
      runCost: {
        create: async () => { throw dbError; },
      },
    };

    const result = await recordCost({
      runId: 'run-2',
      node: 'TEST_NODE',
      model: 'gpt-4o',
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.usd, 2.5);
    assert.strictEqual((result as { error: Error }).error, dbError);
  });

  it('emits a structured warning event when RunCost creation fails', async () => {
    const captured = captureLogs();
    const dbError = new Error('database is down');
    (globalThis as { prisma?: unknown }).prisma = {
      runCost: {
        create: async () => { throw dbError; },
      },
    };

    await recordCost({
      runId: 'run-3',
      node: 'TEST_NODE',
      model: 'gpt-4o',
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    });

    assert.strictEqual(captured.warn.length, 1);
    const entry = captured.warn[0] as Record<string, unknown>;
    assert.strictEqual(entry.event, 'record_cost_failed');
    assert.strictEqual(entry.runId, 'run-3');
    assert.strictEqual(entry.node, 'TEST_NODE');
    assert.strictEqual(entry.model, 'gpt-4o');
    assert.strictEqual(entry.usd, 2.5);
    assert.strictEqual(entry.error, dbError);
    assert.strictEqual(captured.error.length, 0);
  });

  it('never throws even when RunCost creation fails', async () => {
    (globalThis as { prisma?: unknown }).prisma = {
      runCost: {
        create: async () => { throw new Error('kaboom'); },
      },
    };

    await assert.doesNotReject(
      recordCost({
        runId: 'run-4',
        node: 'TEST_NODE',
        model: 'gpt-4o',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      }),
    );
  });
});
