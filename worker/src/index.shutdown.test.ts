import { describe, it, before } from 'node:test';
import assert from 'node:assert';
import type { BrowserContext, Page } from 'playwright';
import type { QueueItem, Session } from './modules/types.js';

process.env.APP_URL = 'http://localhost:3210';
process.env.WORKER_SECRET = 'secret';
process.env.NEXUS_SHUTDOWN_TIMEOUT_MS = '500';
process.env.MAX_RETRIES = '0';
process.env.STAGEHAND_ENABLED = 'false';
process.env.MAINTENANCE_SWEEP_MS = '0';

const { WORKER_ID, processJob, tick, shutdown } = await import('./index.js');

let fetchCalls: string[] = [];

async function mockFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.toString(), process.env.APP_URL);
  fetchCalls.push(url.pathname);
  if (url.pathname === '/api/worker/browser-lease') {
    const body = JSON.parse(String(init?.body ?? '{}')) as { action?: string; ownerTaskId?: string };
    if (body.action === 'RELEASE') return Response.json({ success: true, released: true });
    return Response.json({
      success: true,
      lease: {
        id: `lease-${body.ownerTaskId ?? 'shutdown'}`,
        fenceToken: 'f'.repeat(43),
        generation: 1,
        leaseUntil: new Date(Date.now() + 120_000).toISOString(),
      },
    });
  }
  if (url.pathname === '/api/worker/apply-session') return Response.json({ cookies: [] });
  if (url.pathname === '/api/worker/queue') return Response.json({ queue: [] });
  if (url.pathname === '/api/worker/apply-tasks/claim') return Response.json({ queue: [] });
  return Response.json({ success: true });
}

before(() => {
  fetchCalls = [];
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

describe('shutdown', () => {
  it('waits for in-flight processJob and stops new ticks', async () => {
    const fakePage = {
      goto: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        throw new Error('fake navigation timeout');
      },
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
      evaluate: async () => false,
      url: () => 'https://example.com/job',
      title: async () => 'Example job',
      close: async () => {},
      context: () => fakeContext,
      frames: () => [],
      locator: () => ({
        count: async () => 0,
        innerText: async () => '',
        first: () => ({ count: async () => 0, click: async () => {} }),
      }),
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

    const fakeItem: QueueItem = {
      userId: 'user-shutdown',
      applyTaskId: 'task-shutdown',
      applyRunId: 'run-shutdown',
      workerId: WORKER_ID,
      attemptCount: 1,
      cancelEpoch: 0,
      policyHash: 'a'.repeat(64),
      factHash: 'b'.repeat(64),
      documentHash: null,
      jobKey: 'test-job',
      applyUrl: 'https://example.com/job',
      title: 'Test',
      company: 'Test Co',
    };

    const start = Date.now();
    const jobPromise = processJob(fakeContext, fakeItem);
    const code = await shutdown();
    const elapsed = Date.now() - start;

    assert.strictEqual(code, 0, 'shutdown should exit cleanly when in-flight job finishes');
    assert(elapsed >= 80 && elapsed < 500, `expected shutdown to wait for job, got ${elapsed}ms`);
    await jobPromise;

    const before = fetchCalls.length;
    await tick(fakeSession);
    const after = fetchCalls.length;
    assert.strictEqual(after, before, 'tick should not call the API while shutting down');
  });
});
