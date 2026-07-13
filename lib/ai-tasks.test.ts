import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import { persistLog } from './ai-tasks';
import { logger } from './logger';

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
  logger.info = () => { /* no-op for tests */ };
  logger.warn = () => { /* no-op for tests */ };
  logger.error = () => { /* no-op for tests */ };
}

after(() => {
  (globalThis as { prisma?: unknown }).prisma = originalPrisma;
  restoreLogs();
});

const baseEntry = {
  aiCallId: 'ai-call-1',
  runId: 'run-1',
  jobId: 'job-1',
  action: 'SCORE_JOB',
  promptVersion: 'score_v2_1',
  modelVersion: 'openai/gpt-4o',
  promptSnapshot: 'prompt text',
  rawResponse: '{"score":0.5}',
  latencyMs: 123,
};

describe('persistLog error handling', () => {
  beforeEach(() => {
    captureLogs();
  });

  it('writes an AiLog row successfully', async () => {
    const aiLogCalls: unknown[] = [];
    const deadLetterCalls: unknown[] = [];
    (globalThis as { prisma?: unknown }).prisma = {
      aiLog: {
        create: async (args: { data: Record<string, unknown> }) => {
          aiLogCalls.push(args);
          return { id: 'log-1' };
        },
      },
      deadLetter: {
        create: async (args: { data: Record<string, unknown> }) => {
          deadLetterCalls.push(args);
          return { id: 'dl-1' };
        },
      },
    };

    await persistLog(baseEntry);

    assert.strictEqual(aiLogCalls.length, 1);
    const createArgs = aiLogCalls[0] as { data: Record<string, unknown> };
    assert.strictEqual(createArgs.data.ai_call_id, baseEntry.aiCallId);
    assert.strictEqual(createArgs.data.run_id, baseEntry.runId);
    assert.strictEqual(deadLetterCalls.length, 0);
  });

  it('silently swallows P2002 idempotency race', async () => {
    const captured = captureLogs();
    const deadLetterCalls: unknown[] = [];
    const prismaError = new Error('Unique constraint failed on ai_call_id');
    (prismaError as { code?: string }).code = 'P2002';
    (globalThis as { prisma?: unknown }).prisma = {
      aiLog: {
        create: async () => { throw prismaError; },
      },
      deadLetter: {
        create: async (args: { data: Record<string, unknown> }) => {
          deadLetterCalls.push(args);
          return { id: 'dl-1' };
        },
      },
    };

    await assert.doesNotReject(persistLog(baseEntry));
    assert.strictEqual(deadLetterCalls.length, 0);
    assert.strictEqual(captured.warn.length, 0);
    assert.strictEqual(captured.error.length, 0);
  });

  it('silently swallows P2003 missing parent run', async () => {
    const captured = captureLogs();
    const deadLetterCalls: unknown[] = [];
    const prismaError = new Error('Foreign key constraint failed on run_id');
    (prismaError as { code?: string }).code = 'P2003';
    (globalThis as { prisma?: unknown }).prisma = {
      aiLog: {
        create: async () => { throw prismaError; },
      },
      deadLetter: {
        create: async (args: { data: Record<string, unknown> }) => {
          deadLetterCalls.push(args);
          return { id: 'dl-1' };
        },
      },
    };

    await assert.doesNotReject(persistLog(baseEntry));
    assert.strictEqual(deadLetterCalls.length, 0);
    assert.strictEqual(captured.warn.length, 0);
    assert.strictEqual(captured.error.length, 0);
  });

  it('logs an unknown Prisma error and creates a DeadLetter', async () => {
    const captured = captureLogs();
    const deadLetterCalls: unknown[] = [];
    const prismaError = new Error('connection lost');
    (prismaError as { code?: string }).code = 'P9999';
    (globalThis as { prisma?: unknown }).prisma = {
      aiLog: {
        create: async () => { throw prismaError; },
      },
      deadLetter: {
        create: async (args: { data: Record<string, unknown> }) => {
          deadLetterCalls.push(args);
          return { id: 'dl-1' };
        },
      },
    };

    await assert.doesNotReject(persistLog(baseEntry));
    assert.strictEqual(captured.error.length, 1);
    const logEntry = captured.error[0] as Record<string, unknown>;
    assert.strictEqual(logEntry.event, 'persist_log_failed');
    assert.strictEqual(logEntry.runId, baseEntry.runId);
    assert.strictEqual(logEntry.aiCallId, baseEntry.aiCallId);
    assert.strictEqual(logEntry.action, baseEntry.action);
    assert.strictEqual(logEntry.error, prismaError);
    assert.strictEqual(deadLetterCalls.length, 1);
    const dlArgs = deadLetterCalls[0] as { data: Record<string, unknown> };
    assert.strictEqual(dlArgs.data.task_type, baseEntry.action);
    assert.strictEqual(dlArgs.data.last_error, 'connection lost');
    assert.strictEqual((dlArgs.data.payload as { runId: string }).runId, baseEntry.runId);
  });

  it('logs a non-Prisma error and creates a DeadLetter', async () => {
    const captured = captureLogs();
    const deadLetterCalls: unknown[] = [];
    const error = new Error('unexpected');
    (globalThis as { prisma?: unknown }).prisma = {
      aiLog: {
        create: async () => { throw error; },
      },
      deadLetter: {
        create: async (args: { data: Record<string, unknown> }) => {
          deadLetterCalls.push(args);
          return { id: 'dl-1' };
        },
      },
    };

    await assert.doesNotReject(persistLog(baseEntry));
    assert.strictEqual(captured.error.length, 1);
    assert.strictEqual(deadLetterCalls.length, 1);
  });

  it('swallows a DeadLetter write failure so the run is not broken', async () => {
    const captured = captureLogs();
    const aiLogError = new Error('connection lost');
    (aiLogError as { code?: string }).code = 'P9999';
    (globalThis as { prisma?: unknown }).prisma = {
      aiLog: {
        create: async () => { throw aiLogError; },
      },
      deadLetter: {
        create: async () => { throw new Error('dead letter overflow'); },
      },
    };

    await assert.doesNotReject(persistLog(baseEntry));
    assert.strictEqual(captured.error.length, 2);
    assert.strictEqual((captured.error[1] as Record<string, unknown>).event, 'dead_letter_failed');
  });
});
