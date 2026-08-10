import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import { logger } from './logger';
import {
  PRODUCT_DAILY_BUDGET_USD,
  PRODUCT_MISSION_BUDGET_USD,
  PRODUCT_VISION_BUDGET_USD,
  estimateModelCallUsd,
  getDispatchStatus,
  markModelOutcomeUnknown,
  recordCost,
  recordModelDispatch,
  reconcileBudgetAmount,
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
      $transaction: async (ops: unknown[]) => Promise.all(ops),
      externalAgentRun: {
        findFirst: async () => ({ id: 'external-1' }),
      },
      budgetReservation: {
        updateMany: async () => {
          releases += 1;
          return { count: 1 };
        },
      },
      modelCallAttempt: {
        findFirst: async () => null,
        updateMany: async () => ({ count: 0 }),
      },
    };
    assert.equal(await releaseBudget('reservation-1'), false);
    assert.equal(releases, 0);
  });

  it('refuses to release a reservation whose model call was already dispatched', async () => {
    let releases = 0;
    (globalThis as { prisma?: unknown }).prisma = {
      $transaction: async (ops: unknown[]) => Promise.all(ops),
      externalAgentRun: {
        findFirst: async () => null,
      },
      budgetReservation: {
        updateMany: async () => {
          releases += 1;
          return { count: 1 };
        },
      },
      modelCallAttempt: {
        findFirst: async () => ({ status: 'DISPATCHED' }),
        updateMany: async () => ({ count: 0 }),
      },
    };
    assert.equal(await releaseBudget('reservation-dispatched'), false);
    assert.equal(releases, 0);
  });

  it('releases only after no active or uncertain external run remains', async () => {
    let releases = 0;
    (globalThis as { prisma?: unknown }).prisma = {
      $transaction: async (ops: unknown[]) => Promise.all(ops),
      externalAgentRun: {
        findFirst: async () => null,
      },
      budgetReservation: {
        updateMany: async () => {
          releases += 1;
          return { count: 1 };
        },
      },
      modelCallAttempt: {
        findFirst: async () => null,
        updateMany: async () => ({ count: 0 }),
      },
    };
    assert.equal(await releaseBudget('reservation-2'), true);
    assert.equal(releases, 1);
  });
});

type MockPrisma = {
  _calls: Record<string, unknown[]>;
  [key: string]: unknown;
};

function makeMockPrisma(overrides: Record<string, unknown> = {}): MockPrisma {
  const calls: Record<string, unknown[]> = {};
  const record = (model: string, op: string, args: unknown) => {
    calls[`${model}.${op}`] = calls[`${model}.${op}`] ?? [];
    calls[`${model}.${op}`]!.push(args);
  };
  const self: MockPrisma = {
    $transaction: async (arg: unknown) => {
      if (typeof arg === 'function') return arg(self);
      if (Array.isArray(arg)) return Promise.all(arg);
      return arg;
    },
    budgetReservation: {
      findUnique: async (args: unknown) => { record('budgetReservation', 'findUnique', args); return overrides.reservation ?? { id: 'res-1', user_id: 'u-1', run_id: 'r-1', node: 'STAGEHAND', model: 'deepseek/deepseek-v4-flash', max_usd: 0.001, status: 'RESERVED' }; },
      update: async (args: unknown) => { record('budgetReservation', 'update', args); return { id: 'res-1' }; },
      updateMany: async (args: unknown) => { record('budgetReservation', 'updateMany', args); return { count: 1 }; },
    },
    modelCallAttempt: {
      findFirst: async (args: unknown) => { record('modelCallAttempt', 'findFirst', args); return overrides.attempt ?? null; },
      findUnique: async (args: unknown) => { record('modelCallAttempt', 'findUnique', args); return overrides.attempt ?? null; },
      create: async (args: unknown) => { record('modelCallAttempt', 'create', args); return { id: 'att-1' }; },
      update: async (args: unknown) => { record('modelCallAttempt', 'update', args); return { id: 'att-1' }; },
      updateMany: async (args: unknown) => { record('modelCallAttempt', 'updateMany', args); return { count: 1 }; },
    },
    runCost: {
      create: async (args: unknown) => { record('runCost', 'create', args); return { id: 'rc-1' }; },
    },
    externalAgentRun: {
      findFirst: async (args: unknown) => { record('externalAgentRun', 'findFirst', args); return overrides.activeExternalRun ?? null; },
    },
    _calls: calls,
  };
  return self;
}

describe('model-call dispatch lifecycle', () => {
  after(() => {
    (globalThis as { prisma?: unknown }).prisma = originalPrisma;
  });

  it('records DISPATCHED immediately before the provider fetch', async () => {
    const mock = makeMockPrisma({
      attempt: { id: 'att-1', reservation_id: 'res-1', status: 'NOT_DISPATCHED', reserved_usd: 0.001 },
    });
    (globalThis as { prisma?: unknown }).prisma = mock;

    await recordModelDispatch({ reservationId: 'res-1' });

    const updateCalls = (mock._calls['modelCallAttempt.updateMany'] ?? []) as { where: { id: string; status: { in: string[] } }; data: Record<string, unknown> }[];
    assert.equal(updateCalls.length, 1);
    assert.equal(updateCalls[0].where.id, 'att-1');
    assert.ok(updateCalls[0].where.status.in.includes('NOT_DISPATCHED'), 'dispatch update must CAS on non-terminal status');
    assert.equal(updateCalls[0].data.status, 'DISPATCHED');
    assert.ok(updateCalls[0].data.dispatched_at instanceof Date);
  });

  it('creates a DISPATCHED attempt as a fallback if the attempt was lost', async () => {
    const mock = makeMockPrisma({ attempt: null });
    (globalThis as { prisma?: unknown }).prisma = mock;

    await recordModelDispatch({ reservationId: 'res-1' });

    const createCalls = (mock._calls['modelCallAttempt.create'] ?? []) as { data: Record<string, unknown> }[];
    assert.equal(createCalls.length, 1);
    assert.equal(createCalls[0].data.status, 'DISPATCHED');
    assert.equal(createCalls[0].data.reservation_id, 'res-1');
  });

  it('reconciles a dispatch to SETTLED and records a RunCost', async () => {
    const mock = makeMockPrisma({
      reservation: { id: 'res-1', user_id: 'u-1', run_id: 'r-1', node: 'SCORE_JOB', model: 'deepseek/deepseek-v4-flash', status: 'RESERVED', max_usd: 0.001 },
      attempt: { id: 'att-1', reservation_id: 'res-1', status: 'DISPATCHED', reserved_usd: 0.001 },
    });
    (globalThis as { prisma?: unknown }).prisma = mock;

    await reconcileBudgetAmount('res-1', { model: 'deepseek/deepseek-v4-flash', actualUsd: 0.0001, inputTokens: 100, outputTokens: 10 });

    const runCostCalls = (mock._calls['runCost.create'] ?? []) as { data: Record<string, unknown> }[];
    assert.equal(runCostCalls.length, 1);
    assert.equal(runCostCalls[0].data.usd, 0.0001);

    const attemptUpdates = (mock._calls['modelCallAttempt.updateMany'] ?? []) as { where: { id: string; status: { in: string[] } }; data: Record<string, unknown> }[];
    assert.equal(attemptUpdates.length, 1);
    assert.equal(attemptUpdates[0].where.id, 'att-1');
    assert.ok(attemptUpdates[0].where.status.in.includes('DISPATCHED'), 'reconcile must CAS on the exact attempt id and non-terminal status');
    assert.equal(attemptUpdates[0].data.status, 'SETTLED');
    assert.equal(attemptUpdates[0].data.actual_usd, 0.0001);
  });

  it('pre-dispatch local failure releases the reservation and records zero cost', async () => {
    const mock = makeMockPrisma({
      reservation: { id: 'res-1', user_id: 'u-1', run_id: 'r-1', node: 'STAGEHAND', model: 'deepseek/deepseek-v4-flash', status: 'RESERVED', max_usd: 0.001 },
      attempt: { id: 'att-1', reservation_id: 'res-1', status: 'NOT_DISPATCHED', reserved_usd: 0.001 },
    });
    (globalThis as { prisma?: unknown }).prisma = mock;

    const result = await markModelOutcomeUnknown('res-1', new Error('MODEL_REQUEST_POLICY_DENIED'));

    assert.equal(result.status, 'RELEASED');
    assert.equal(result.hold, false);

    const attemptUpdates = (mock._calls['modelCallAttempt.updateMany'] ?? []) as { where: { id: string; status: { in: string[] } | string }; data: Record<string, unknown> }[];
    assert.equal(attemptUpdates.length, 2); // markModelOutcomeUnknown + releaseBudget
    const firstAttemptUpdate = attemptUpdates.find((u) => u.data.error_code === 'MODEL_REQUEST_POLICY_DENIED') ?? attemptUpdates[0];
    assert.equal(firstAttemptUpdate.where.id, 'att-1');
    assert.equal(firstAttemptUpdate.data.actual_usd, 0);

    const reservationUpdates = (mock._calls['budgetReservation.updateMany'] ?? []) as { data: Record<string, unknown> }[];
    assert.ok(reservationUpdates.some((u) => u.data.status === 'RELEASED'));
  });

  it('post-dispatch failure marks OUTCOME_UNKNOWN with a bounded hold', async () => {
    const mock = makeMockPrisma({
      reservation: { id: 'res-1', user_id: 'u-1', run_id: 'r-1', node: 'STAGEHAND', model: 'deepseek/deepseek-v4-flash', status: 'RESERVED', max_usd: 0.001 },
      attempt: { id: 'att-1', reservation_id: 'res-1', status: 'DISPATCHED', reserved_usd: 0.001 },
    });
    (globalThis as { prisma?: unknown }).prisma = mock;

    const result = await markModelOutcomeUnknown('res-1', new Error('MODEL_PROVIDER_RESULT_UNKNOWN'));

    assert.equal(result.status, 'OUTCOME_UNKNOWN');
    assert.equal(result.hold, true);

    const reservationUpdates = (mock._calls['budgetReservation.updateMany'] ?? []) as { data: Record<string, unknown> }[];
    const holdUpdate = reservationUpdates.find((u) => u.data.expires_at);
    assert.ok(holdUpdate);
    const expiresAt = holdUpdate!.data.expires_at as Date;
    const oneYear = Date.now() + 365 * 24 * 60 * 60 * 1000;
    const oneHour = Date.now() + 60 * 60 * 1000;
    assert.ok(expiresAt.getTime() < oneYear, 'OUTCOME_UNKNOWN hold must not be 365 days');
    assert.ok(expiresAt.getTime() > oneHour, 'OUTCOME_UNKNOWN hold should be at least a few hours');

    const attemptUpdates = (mock._calls['modelCallAttempt.updateMany'] ?? []) as { where: { id: string; status: { in: string[] } }; data: Record<string, unknown> }[];
    const outcomeUpdate = attemptUpdates.find((u) => u.data.status === 'OUTCOME_UNKNOWN');
    assert.ok(outcomeUpdate);
    assert.equal(outcomeUpdate!.where.id, 'att-1');
    assert.ok(outcomeUpdate!.where.status.in.includes('DISPATCHED'), 'OUTCOME_UNKNOWN update must CAS on the exact dispatched attempt');
    assert.equal(outcomeUpdate!.data.error_code, 'MODEL_PROVIDER_RESULT_UNKNOWN');
  });

  it('looks up the persistent dispatch status for a reservation', async () => {
    const mock = makeMockPrisma({
      reservation: { id: 'res-1', status: 'RESERVED', max_usd: 0.001 },
      attempt: { id: 'att-1', reservation_id: 'res-1', status: 'DISPATCHED', reserved_usd: 0.001, actual_usd: null, error_code: null, dispatched_at: new Date() },
    });
    (globalThis as { prisma?: unknown }).prisma = mock;

    const status = await getDispatchStatus('res-1');

    assert.equal(status.dispatchStatus, 'DISPATCHED');
    assert.equal(status.reservationStatus, 'RESERVED');
    assert.equal(status.reservedUsd, 0.001);
    assert.equal(status.actualUsd, 0);
  });

  it('provider error on a DISPATCHED attempt becomes OUTCOME_UNKNOWN, not released', async () => {
    const mock = makeMockPrisma({
      reservation: { id: 'res-1', user_id: 'u-1', run_id: 'r-1', node: 'STAGEHAND', model: 'deepseek/deepseek-v4-flash', status: 'RESERVED', max_usd: 0.001 },
      attempt: { id: 'att-1', reservation_id: 'res-1', status: 'DISPATCHED', reserved_usd: 0.001 },
    });
    (globalThis as { prisma?: unknown }).prisma = mock;

    const result = await markModelOutcomeUnknown('res-1', new Error('STAGEHAND_PROVIDER_HTTP_429'));

    assert.equal(result.status, 'OUTCOME_UNKNOWN');

    const reservationUpdates = (mock._calls['budgetReservation.updateMany'] ?? []) as { data: Record<string, unknown> }[];
    assert.ok(!reservationUpdates.some((u) => u.data.status === 'RELEASED'), 'provider error must not release the reservation');
  });
});
