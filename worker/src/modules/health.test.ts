import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { reportWorkerMetrics } from './health.js';

let requests: { pathname: string; method?: string; body: Record<string, unknown> }[] = [];

async function mockFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.toString());
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  requests.push({ pathname: url.pathname, method: init?.method, body });
  return Response.json({ success: true });
}

beforeEach(() => {
  requests = [];
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

describe('health', () => {
  it('reportWorkerMetrics POSTs inFlight and workerId to /api/worker/metrics', async () => {
    await reportWorkerMetrics(3, 'worker-1');
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].pathname, '/api/worker/metrics');
    assert.strictEqual(requests[0].method, 'POST');
    assert.strictEqual(requests[0].body.inFlight, 3);
    assert.strictEqual(requests[0].body.workerId, 'worker-1');
  });

  it('reportWorkerMetrics defaults workerId to hostname-pid', async () => {
    await reportWorkerMetrics(0);
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].pathname, '/api/worker/metrics');
    assert.strictEqual(requests[0].body.inFlight, 0);
    assert.strictEqual(typeof requests[0].body.workerId, 'string');
    assert.ok((requests[0].body.workerId as string).includes('-'));
  });

  it('reportWorkerMetrics does not throw when the app returns an error', async () => {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ success: false, error: 'boom' }), { status: 500 });
    await assert.doesNotReject(() => reportWorkerMetrics(1, 'worker-2'));
  });
});
