import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { QueueItem } from './types.js';
import { acquireBrowserLease, BrowserLeaseLostError } from './browser-lease.js';

const originalFetch = globalThis.fetch;
let calls: Array<Record<string, unknown>> = [];
let rejectRenewal = false;

function item(): QueueItem {
  return {
    userId: 'user-1',
    applyTaskId: 'task-1',
    jobKey: 'job-1',
    applyUrl: 'https://jobs.example.com/apply',
    title: 'Engineer',
    company: 'Example',
  };
}

function leaseResponse() {
  return {
    success: true,
    lease: {
      id: 'lease-1',
      fenceToken: 'f'.repeat(43),
      generation: 7,
      leaseUntil: new Date(Date.now() + 120_000).toISOString(),
    },
  };
}

beforeEach(() => {
  calls = [];
  rejectRenewal = false;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push(body);
    if (rejectRenewal && body.action === 'RENEW') {
      return Response.json({ success: false, error: 'BROWSER_LEASE_FENCE_REJECTED' }, { status: 409 });
    }
    if (body.action === 'RELEASE') return Response.json({ success: true, released: true });
    return Response.json(leaseResponse());
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('browser lease fencing client', () => {
  it('propagates the acquired fence to QueueItem and every bound mutation', async () => {
    const queueItem = item();
    const lease = await acquireBrowserLease(queueItem);

    assert.equal(queueItem.browserLeaseId, 'lease-1');
    assert.equal(queueItem.browserFenceToken, 'f'.repeat(43));
    assert.equal(queueItem.browserLeaseGeneration, 7);
    assert.ok(Date.parse(queueItem.browserLeaseUntil ?? '') > Date.now());

    await lease.setEngine('SKYVERN', 'http://127.0.0.1:9222');
    await lease.renewNow();
    await lease.release();

    assert.deepEqual(calls.map((call) => call.action), ['ACQUIRE', 'SET_ENGINE', 'RENEW', 'RELEASE']);
    for (const call of calls.slice(1)) {
      assert.equal(call.leaseId, 'lease-1');
      assert.equal(call.fenceToken, 'f'.repeat(43));
      assert.equal(call.generation, 7);
      assert.equal(call.ownerTaskId, 'task-1');
    }
    assert.equal(calls[1]?.engine, 'SKYVERN');
  });

  it('aborts authority and fails closed when renewal rejects the fence', async () => {
    const lease = await acquireBrowserLease(item());
    rejectRenewal = true;

    await assert.rejects(() => lease.renewNow(), BrowserLeaseLostError);
    assert.equal(lease.isLost(), true);
    assert.equal(lease.signal.aborted, true);
    assert.throws(() => lease.assertActive(), BrowserLeaseLostError);

    await lease.release();
    assert.deepEqual(calls.map((call) => call.action), ['ACQUIRE', 'RENEW', 'RELEASE']);
  });

  it('rejects an acquire response that omits the server-issued fence', async () => {
    globalThis.fetch = (async () => Response.json({
      success: true,
      lease: { id: 'lease-1', leaseUntil: new Date(Date.now() + 60_000).toISOString() },
    })) as typeof fetch;

    await assert.rejects(() => acquireBrowserLease(item()), /INVALID_BROWSER_LEASE_RESPONSE/);
  });
});
