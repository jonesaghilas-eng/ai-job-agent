import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert';
import type { BrowserContext, Page } from 'playwright';
import type { QueueItem, Session } from './modules/types.js';

const MOCK_APP_URL = 'http://127.0.0.1:9999';

process.env.APP_URL = MOCK_APP_URL;
process.env.WORKER_SECRET = 'secret';
process.env.NEXUS_SHUTDOWN_TIMEOUT_MS = '100';
process.env.MAX_RETRIES = '0';
process.env.MAX_FORM_STEPS = '1';
process.env.STAGEHAND_ENABLED = 'false';
process.env.STAGEHAND_LOCAL = 'true';
process.env.STAGEHAND_LOCAL_OWNED = 'true';
process.env.STAGEHAND_LOCAL_CDP = 'false';
process.env.STAGEHAND_LLM_API_KEY = 'fake-stagehand-key';
process.env.SKYVERN_ENABLED = 'true';
process.env.SKYVERN_API_KEY = 'fake-skyvern-key';
process.env.SKYVERN_PILOT = 'true';
process.env.SKYVERN_PILOT_VERSION = '2025-1';
process.env.SKYVERN_BASE_URL = MOCK_APP_URL;
process.env.SKYVERN_MIN_RERUN_MS = '1000';
process.env.SKYVERN_LOCAL_MANAGED = 'false';
process.env.HEADLESS = 'true';
process.env.MAINTENANCE_SWEEP_MS = '0';
process.env.GMAIL_CONFIRMATION_SWEEP_MS = '0';
process.env.AUTO_TRIGGER_EVERY_MS = '0';
process.env.QUIET_HOURS = '0-0';
process.env.DAILY_APPLY_CAP = '1000';
process.env.HARD_WALL_COOLDOWN_MS = '0';
process.env.WORKER_CONCURRENCY = '1';

const index = await import('./index.js');
const {
  WORKER_ID,
  tick,
  runSkyvernFallback,
  runLocalStagehandOwnedPreparation,
  getSkyvernGlobalCooldownUntil,
  chooseBrowserRuntime,
  shutdown,
} = index;
const {
  initWorkerState,
  flushWorkerState,
  deleteWorkerState,
  loadWorkerState,
  loadAllWorkerState,
  WORKER_STATE_KEYS,
} = await import('./modules/worker-state.js');
const { flushReports } = await import('./modules/reporter.js');

let apiState = new Map<string, unknown>();
let fetchCalls: string[] = [];
let updateBodies: Record<string, unknown>[] = [];
let budgetBodies: Record<string, unknown>[] = [];
let claimCount = 0;
let claimQueue: QueueItem[] = [];

function pageLocator() {
  return {
    count: async () => 0,
    innerText: async () => '',
    first: () => ({ count: async () => 0, click: async () => {} }),
    click: async () => {},
  };
}

const fakePage = {
  goto: async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    throw new Error('fake navigation timeout');
  },
  waitForLoadState: async () => {},
  waitForTimeout: async () => {},
  waitForEvent: async () => null,
  evaluate: async () => [],
  url: () => 'https://example.com/job',
  title: async () => 'Example job',
  content: async () => '',
  close: async () => {},
  context: () => fakeContext,
  frames: () => [fakePage],
  mainFrame: () => fakePage,
  $$: async () => [],
  locator: pageLocator,
  screenshot: async () => Buffer.from(''),
  on: () => {},
} as unknown as Page;

const fakeContext = {
  newPage: async () => fakePage,
  addCookies: async () => {},
  on: () => {},
  route: async () => {},
  routeWebSocket: async () => {},
} as unknown as BrowserContext;

const fakeSession = { context: fakeContext, close: async () => {} } as unknown as Session;

function parseBody(init?: RequestInit): Record<string, unknown> {
  try {
    return init?.body ? JSON.parse(String(init.body)) : {};
  } catch {
    return {};
  }
}

async function mockFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.toString());
  fetchCalls.push(url.pathname);
  const body = parseBody(init);

  if (url.pathname === '/api/worker/state') {
    if (init?.method === 'POST') {
      apiState.set(String(body.key), body.value);
      return Response.json({ success: true });
    }
    if (init?.method === 'DELETE') {
      apiState.delete(String(body.key));
      return Response.json({ success: true });
    }
    const key = url.searchParams.get('key');
    return Response.json({ success: true, value: key ? (apiState.has(key) ? apiState.get(key) : null) : null });
  }

  if (url.pathname === '/api/worker/metrics') {
    return Response.json({ success: true });
  }

  if (url.pathname === '/api/worker/apply-tasks/claim') {
    claimCount++;
    return Response.json({ success: true, queue: claimQueue });
  }

  if (url.pathname === '/api/worker/browser-lease') {
    if (body.action === 'RELEASE') return Response.json({ success: true, released: true });
    return Response.json({
      success: true,
      lease: {
        id: `lease-${String(body.ownerTaskId ?? 'test')}`,
        fenceToken: 'f'.repeat(43),
        generation: 1,
        leaseUntil: new Date(Date.now() + 120_000).toISOString(),
      },
    });
  }

  if (url.pathname === '/api/worker/budget') {
    if (init?.method === 'POST') {
      budgetBodies.push(body);
      if (body.action === 'reserve') {
        return Response.json({ success: true, reservationId: `budget-${budgetBodies.length}` });
      }
      return Response.json({ success: true });
    }
    return Response.json({
      success: true,
      withinBudget: true,
      tight: false,
      runUsd: 0,
      runCap: 2,
      dayUsd: 0,
      dayCap: 10,
    });
  }

  if (url.pathname === '/api/worker/queue') {
    return Response.json({ success: true, queue: [] });
  }

  if (url.pathname === '/api/worker/settings') {
    return Response.json({ success: true });
  }

  if (url.pathname === '/api/worker/digest') {
    return Response.json({ success: true });
  }

  if (url.pathname === '/api/worker/apply-diagnostics') {
    return Response.json({ success: true, taskStatus: [] });
  }

  if (url.pathname === '/api/worker/apply-session') {
    return Response.json({ success: true, cookies: [] });
  }

  if (url.pathname === '/api/worker/apply-tasks/update') {
    updateBodies.push(body);
    return Response.json({ success: true });
  }

  if (url.pathname === '/api/worker/failed') {
    return Response.json({ success: true });
  }

  if (url.pathname === '/api/worker/deadletter') {
    return Response.json({ success: true });
  }

  if (url.pathname === '/api/worker/event') {
    return Response.json({ success: true });
  }

  if (url.pathname === '/api/worker/email-apply') {
    return Response.json({ success: true, status: 'not_sent' });
  }

  if (url.pathname === '/api/worker/cv') {
    return new Response('not found', { status: 404 });
  }

  if (url.pathname === '/api/worker/submitted') {
    return Response.json({ success: true });
  }

  if (url.pathname === '/api/worker/unverified-submission') {
    return Response.json({ success: true });
  }

  if (url.pathname === '/api/worker/field-request') {
    return Response.json({ success: true });
  }

  if (url.pathname === '/v1/run/tasks') {
    return Response.json({
      success: true,
      run_id: 'run1',
      status: 'completed',
      output: { submitted: false, blocker: 'no' },
    });
  }

  if (url.pathname === '/v1/runs/run1') {
    return Response.json({
      success: true,
      status: 'completed',
      output: { submitted: false, blocker: 'no' },
    });
  }

  if (url.pathname === '/v1/runs/run1/timeline') {
    return Response.json([
      {
        type: 'thought',
        thought: {
          thought_id: 'thought-1',
          input_token_count: 120,
          output_token_count: 30,
          thought_cost: 0.004,
        },
        children: [],
      },
    ]);
  }

  return new Response(JSON.stringify({ success: false, error: 'not found' }), { status: 404 });
}

beforeEach(async () => {
  globalThis.fetch = mockFetch as unknown as typeof fetch;
  apiState = new Map<string, unknown>();
  fetchCalls = [];
  updateBodies = [];
  budgetBodies = [];
  claimCount = 0;
  claimQueue = [];

  await flushWorkerState().catch(() => {});
  await flushReports().catch(() => {});
  await Promise.all(WORKER_STATE_KEYS.map((key) => deleteWorkerState(key).catch(() => {})));

  apiState.set('stagehand:cooldown', 0);
  apiState.set('skyvern:cooldown', 0);
  apiState.set('skyvern:runs', {});
  await initWorkerState();
});

after(async () => {
  await shutdown();
});

function makeQueueItem(overrides: Partial<QueueItem> & { applyTaskId: string; applyRunId: string; jobKey: string }): QueueItem {
  return {
    workerId: WORKER_ID,
    attemptCount: 1,
    cancelEpoch: 0,
    phase: 'CLAIMED',
    userId: 'user-1',
    applyUrl: 'https://example.com/job',
    title: 'Test',
    company: 'Test Co',
    contextId: null,
    autoSubmit: false,
    readyToSubmit: false,
    browserHealth: [],
    applyProfile: {},
    transientAnswers: {},
    engineStats: {},
    skyvernLastRunAt: null,
    policyHash: 'a'.repeat(64),
    factHash: 'b'.repeat(64),
    documentHash: null,
    applyAccount: { email: null, password: null, autoCreate: false },
    ...overrides,
  };
}

describe('integration', () => {
  it('restart: persisted cooldowns are reloaded and respected', async () => {
    const future = Date.now() + 60 * 60 * 1000;

    await Promise.all(['skyvern:cooldown', 'stagehand:cooldown'].map((key) => deleteWorkerState(key)));
    apiState.set('skyvern:cooldown', future);
    apiState.set('stagehand:cooldown', future);
    apiState.set('skyvern:runs', {});
    await initWorkerState();

    const all = await loadAllWorkerState();
    assert.strictEqual(all['skyvern:cooldown'], future);
    assert.strictEqual(all['stagehand:cooldown'], future);

    assert.strictEqual(await loadWorkerState<number>('skyvern:cooldown'), future);
    assert.strictEqual(await getSkyvernGlobalCooldownUntil(), future);

    const item = makeQueueItem({ applyTaskId: 'task-restart', applyRunId: 'run-restart', jobKey: 'job-restart' });

    const skyvern = await runSkyvernFallback({ item, provider: 'Generic', stageReport: [], reason: 'test' });
    assert.strictEqual(skyvern.attempted, false);
    assert.strictEqual(
      skyvern.reason,
      'skyvern_local_managed_required',
      'an external Skyvern URL must fail closed before any provider interaction',
    );

    const stagehand = await runLocalStagehandOwnedPreparation({ item, provider: 'Generic', stageReport: [], reason: 'test' });
    assert.strictEqual(stagehand.attempted, false);
    assert.strictEqual(stagehand.reason, 'stagehand_pilot_disabled');

    assert.strictEqual(chooseBrowserRuntime(item), 'local');
  });

  it('crash recovery: tick reclaims a lease-expired task and dispatches processJob', async () => {
    claimQueue = [
      makeQueueItem({ applyTaskId: 'task-crash', applyRunId: 'run-crash', jobKey: 'job-crash', phase: 'LEASE_EXPIRED_RETRY' }),
    ];

    await tick(fakeSession);
    assert.strictEqual(claimCount, 1);
    assert.ok(fetchCalls.includes('/api/worker/apply-tasks/claim'));
    assert.ok(updateBodies.some((b) => b.status === 'BROWSER_RUNNING' && b.phase === 'STARTING'));

    await tick(fakeSession);
    assert.strictEqual(claimCount, 2);
    const starts = updateBodies.filter((b) => b.status === 'BROWSER_RUNNING' && b.phase === 'STARTING');
    assert.strictEqual(starts.length, 2, 'processJob should be dispatched again for the reclaimed task');
  });

  it('queue claiming: tick calls apply-tasks/claim and dispatches returned jobs to processJob', async () => {
    claimQueue = [
      makeQueueItem({ applyTaskId: 'task-claim', applyRunId: 'run-claim', jobKey: 'job-claim' }),
    ];

    await tick(fakeSession);

    assert.strictEqual(claimCount, 1);
    assert.ok(fetchCalls.includes('/api/worker/apply-tasks/claim'));
    assert.ok(updateBodies.some((b) => b.status === 'BROWSER_RUNNING' && b.phase === 'STARTING'));
    assert.ok(updateBodies.some((b) => b.status === 'RETRY_SCHEDULED' && b.phase === 'PAGE_LOAD_FAILED'));
  });

  it('Skyvern safety boundary: external/non-managed configuration never starts a run', async () => {
    const item = makeQueueItem({ applyTaskId: 'task-skyvern', applyRunId: 'run-skyvern', jobKey: 'job-skyvern' });

    const first = await runSkyvernFallback({ item, provider: 'Generic', stageReport: [], reason: 'test' });
    assert.strictEqual(first.attempted, false);
    assert.strictEqual(first.submitted, false);
    assert.strictEqual(first.reason, 'skyvern_local_managed_required');
    assert.strictEqual(budgetBodies.length, 0, 'disabled Skyvern must not reserve provider budget');
    assert.ok(!fetchCalls.includes('/v1/run/tasks'), 'disabled Skyvern must not call a provider endpoint');

    const second = await runSkyvernFallback({ item, provider: 'Generic', stageReport: [], reason: 'test' });
    assert.strictEqual(second.attempted, false);
    assert.strictEqual(second.reason, 'skyvern_local_managed_required');
  });

  it('duplicate prevention: apply-tasks/claim returns distinct tasks', async () => {
    const task1 = makeQueueItem({ applyTaskId: 'task-dup-1', applyRunId: 'run-a', jobKey: 'job-dup-1' });
    const task2 = makeQueueItem({ applyTaskId: 'task-dup-2', applyRunId: 'run-b', jobKey: 'job-dup-2' });
    claimQueue = [task1, task2];

    await tick(fakeSession);

    const starts = updateBodies.filter((b) => b.status === 'BROWSER_RUNNING' && b.phase === 'STARTING');
    const taskIds = new Set(starts.map((b) => b.taskId));
    assert.strictEqual(taskIds.size, 2, 'claim returned distinct tasks and each was dispatched once');
  });
});
