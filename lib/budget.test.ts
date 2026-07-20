import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import { logger } from './logger';
import {
  PRODUCT_DAILY_BUDGET_USD,
  PRODUCT_MISSION_BUDGET_USD,
  PRODUCT_VISION_BUDGET_USD,
  estimateModelCallUsd,
  recordCost,
  releaseBudget,
  stockholmBudgetWindow,
} from './budget';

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

describe('model-call reservation estimate', () => {
  it('keeps a bounded DeepSeek batch below the mission cap', () => {
    const estimate = estimateModelCallUsd({
      model: 'deepseek/deepseek-v4-flash',
      inputChars: 70_000,
      maxOutputTokens: 4_096,
    });
    assert.ok(estimate > 0);
    assert.ok(estimate < PRODUCT_MISSION_BUDGET_USD);
  });

  it('fails expensive models honestly instead of hiding their worst case', () => {
    const estimate = estimateModelCallUsd({
      model: 'openai/gpt-4o',
      inputChars: 70_000,
      maxOutputTokens: 4_096,
    });
    assert.ok(estimate > PRODUCT_MISSION_BUDGET_USD);
  });
});

describe('product budget boundary', () => {
  it('pins the hard product ceilings', () => {
    assert.equal(PRODUCT_DAILY_BUDGET_USD, 0.03);
    assert.equal(PRODUCT_MISSION_BUDGET_USD, 0.01);
    assert.equal(PRODUCT_VISION_BUDGET_USD, 0.005);
  });

  it('uses the Stockholm calendar day in winter', () => {
    const window = stockholmBudgetWindow(new Date('2026-01-01T23:30:00.000Z'));
    assert.equal(window.dayKey, '2026-01-02');
    assert.equal(window.start.toISOString(), '2026-01-01T23:00:00.000Z');
    assert.equal(window.end.toISOString(), '2026-01-02T23:00:00.000Z');
  });

  it('uses the Stockholm calendar day across daylight-saving time', () => {
    const spring = stockholmBudgetWindow(new Date('2026-03-29T12:00:00.000Z'));
    assert.equal(spring.start.toISOString(), '2026-03-28T23:00:00.000Z');
    assert.equal(spring.end.toISOString(), '2026-03-29T22:00:00.000Z');
    assert.equal(spring.end.getTime() - spring.start.getTime(), 23 * 60 * 60 * 1000);

    const autumn = stockholmBudgetWindow(new Date('2026-10-25T12:00:00.000Z'));
    assert.equal(autumn.start.toISOString(), '2026-10-24T22:00:00.000Z');
    assert.equal(autumn.end.toISOString(), '2026-10-25T23:00:00.000Z');
    assert.equal(autumn.end.getTime() - autumn.start.getTime(), 25 * 60 * 60 * 1000);
  });
});

describe('uncertain external-run budget holds', () => {
  it('refuses to release a reservation linked to an unknown external outcome', async () => {
    let releases = 0;
    (globalThis as { prisma?: unknown }).prisma = {
      externalAgentRun: {
        findFirst: async () => ({ id: 'external-1' }),
      },
      budgetReservation: {
        updateMany: async () => {
          releases += 1;
          return { count: 1 };
        },
      },
    };
    assert.equal(await releaseBudget('reservation-1'), false);
    assert.equal(releases, 0);
  });

  it('releases only after no active or uncertain external run remains', async () => {
    let releases = 0;
    (globalThis as { prisma?: unknown }).prisma = {
      externalAgentRun: {
        findFirst: async () => null,
      },
      budgetReservation: {
        updateMany: async () => {
          releases += 1;
          return { count: 1 };
        },
      },
    };
    assert.equal(await releaseBudget('reservation-2'), true);
    assert.equal(releases, 1);
  });
});
