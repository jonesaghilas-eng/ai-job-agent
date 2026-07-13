import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  getWorkerHealth,
  getWorkerMetrics,
  postWorkerMetrics,
  type WorkerHealthPrisma,
} from './worker-health';

const originalSecret = process.env.WORKER_SECRET;

function makeFakePrisma(
  counts: Record<string, number> = {},
  state: Map<string, unknown> = new Map(),
): WorkerHealthPrisma {
  return {
    applyTask: {
      count: async (args) => {
        const status = args?.where?.status;
        if (typeof status === 'string') {
          return counts[status] ?? 0;
        }
        if (
          status &&
          typeof status === 'object' &&
          'in' in status &&
          Array.isArray(status.in)
        ) {
          return (status.in as string[]).reduce(
            (sum, s) => sum + (counts[s] ?? 0),
            0,
          );
        }
        return 0;
      },
    },
    workerState: {
      findUnique: async ({ where: { key } }) => {
        if (!state.has(key)) return null;
        return { key, value: JSON.stringify(state.get(key)) };
      },
      upsert: async ({ where: { key }, create: { value } }) => {
        state.set(key, JSON.parse(value));
        return {};
      },
    },
  };
}

beforeEach(() => {
  process.env.WORKER_SECRET = 'test-secret';
});

afterEach(() => {
  if (originalSecret === undefined) {
    delete process.env.WORKER_SECRET;
  } else {
    process.env.WORKER_SECRET = originalSecret;
  }
});

function authRequest(path: string, body?: unknown): Request {
  return new Request(`http://127.0.0.1:3210${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: 'Bearer test-secret',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('worker health endpoints', () => {
  it('getWorkerHealth returns 401 without auth', async () => {
    const req = new Request('http://127.0.0.1:3210/api/worker/health');
    const res = await getWorkerHealth(req, makeFakePrisma());
    assert.strictEqual(res.status, 401);
  });

  it('getWorkerHealth returns ok, queueDepth and inFlight', async () => {
    const state = new Map<string, unknown>([['worker:inFlight', 7]]);
    const prisma = makeFakePrisma({ QUEUED: 3 }, state);
    const res = await getWorkerHealth(authRequest('/api/worker/health'), prisma);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.db, 'connected');
    assert.strictEqual(body.queueDepth, 3);
    assert.strictEqual(body.inFlight, 7);
  });

  it('getWorkerHealth returns inFlight 0 when worker state is missing', async () => {
    const prisma = makeFakePrisma({ QUEUED: 1 });
    const res = await getWorkerHealth(authRequest('/api/worker/health'), prisma);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.inFlight, 0);
  });

  it('getWorkerMetrics returns all counts and cooldowns', async () => {
    const state = new Map<string, unknown>([
      ['skyvern:cooldown', 1000],
      ['stagehand:cooldown', 2000],
      ['browserbase:cooldown', 3000],
    ]);
    const prisma = makeFakePrisma(
      {
        QUEUED: 5,
        BROWSER_RUNNING: 2,
        PREPARING: 1,
        RETRY_SCHEDULED: 1,
        SUBMIT_UNVERIFIED: 3,
        BLOCKED_HUMAN: 1,
        FAILED: 2,
      },
      state,
    );
    const res = await getWorkerMetrics(
      authRequest('/api/worker/metrics'),
      prisma,
    );
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.queueDepth, 5);
    assert.strictEqual(body.inFlight, 4); // 2 + 1 + 1
    assert.strictEqual(body.submitted, 3);
    assert.strictEqual(body.blockedHuman, 1);
    assert.strictEqual(body.failed, 2);
    assert.strictEqual(body.skyvernCooldownUntil, 1000);
    assert.strictEqual(body.stagehandCooldownUntil, 2000);
    assert.strictEqual(body.browserbaseCooldownUntil, 3000);
  });

  it('postWorkerMetrics stores worker:inFlight and worker:workerId', async () => {
    const state = new Map<string, unknown>();
    const prisma = makeFakePrisma({}, state);
    const res = await postWorkerMetrics(
      authRequest('/api/worker/metrics', {
        inFlight: 8,
        workerId: 'worker-1',
      }),
      prisma,
    );
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.success, true);
    assert.strictEqual(state.get('worker:inFlight'), 8);
    assert.strictEqual(state.get('worker:workerId'), 'worker-1');
  });

  it('postWorkerMetrics requires worker auth', async () => {
    const req = new Request('http://127.0.0.1:3210/api/worker/metrics', {
      method: 'POST',
      body: JSON.stringify({ inFlight: 0 }),
    });
    const res = await postWorkerMetrics(req, makeFakePrisma());
    assert.strictEqual(res.status, 401);
  });
});
