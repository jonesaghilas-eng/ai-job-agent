import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import type { BrowserActionBroker } from './browser-action-broker.js';
import type { QueueItem } from './types.js';
import { executeSubmissionCommit } from './submit-executor.js';

const originalFetch = globalThis.fetch;
let requestBodies: Record<string, unknown>[] = [];

function queueItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    userId: 'user-1',
    applyTaskId: 'task-1',
    attemptCount: 3,
    jobKey: 'job-1',
    applyUrl: 'https://jobs.example.com/apply',
    title: 'Engineer',
    company: 'Example',
    autoSubmit: true,
    browserLeaseId: 'lease-1',
    browserFenceToken: 'f'.repeat(43),
    browserLeaseGeneration: 4,
    browserLeaseUntil: new Date(Date.now() + 120_000).toISOString(),
    cancelEpoch: 2,
    policyHash: 'a'.repeat(64),
    factHash: 'b'.repeat(64),
    documentHash: 'c'.repeat(64),
    ...overrides,
  };
}

const page = { url: () => 'https://jobs.example.com/apply' } as Page;
const broker = {} as BrowserActionBroker;

beforeEach(() => {
  requestBodies = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    requestBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return Response.json({ success: true, ok: false, reason: 'test_denial' });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('FINAL_SUBMIT prepare-only gate', () => {
  it('denies the final submit before any network call when prepareOnly is set', async () => {
    const result = await executeSubmissionCommit({
      broker,
      item: queueItem({ prepareOnly: true }),
      page,
      provider: 'Generic',
      stageReport: [],
      workerId: 'worker-1',
    });

    assert.deepEqual(result, { status: 'DENIED', reason: 'prepare_only' });
    assert.equal(requestBodies.length, 0);
  });
});

describe('FINAL_SUBMIT browser fence binding', () => {
  it('sends the live lease identity, rotating token and generation to claim-submit', async () => {
    const result = await executeSubmissionCommit({
      broker,
      item: queueItem(),
      page,
      provider: 'Generic',
      stageReport: [],
      workerId: 'worker-1',
    });

    assert.equal(result.status, 'DENIED');
    assert.equal(requestBodies.length, 1);
    assert.equal(requestBodies[0]?.leaseToken, 'f'.repeat(43));
    assert.equal(requestBodies[0]?.browserFence, 'lease-1');
    assert.equal(requestBodies[0]?.browserLeaseGeneration, 4);
    assert.equal(requestBodies[0]?.workerId, 'worker-1');
    assert.equal(requestBodies[0]?.cancelEpoch, 2);
    assert.equal(requestBodies[0]?.policyHash, 'a'.repeat(64));
    assert.equal(requestBodies[0]?.factHash, 'b'.repeat(64));
    assert.equal(requestBodies[0]?.documentHash, 'c'.repeat(64));
  });

  it('fails before claim-submit when the in-memory lease has expired', async () => {
    const result = await executeSubmissionCommit({
      broker,
      item: queueItem({ browserLeaseUntil: new Date(Date.now() - 1).toISOString() }),
      page,
      provider: 'Generic',
      stageReport: [],
      workerId: 'worker-1',
    });

    assert.deepEqual(result, { status: 'DENIED', reason: 'missing_or_expired_browser_lease_fence' });
    assert.equal(requestBodies.length, 0);
  });
});
