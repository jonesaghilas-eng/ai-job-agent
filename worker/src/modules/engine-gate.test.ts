import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { decodeCapability } from '../../../lib/engine-capability';
import { issueTestStagehandCapability, issueTestSkyvernCapability } from '../../../lib/engine-capability-test-helpers.js';
import {
  stagehandEngineEnabled,
  requestEngineCapability,
} from './engine-gate.js';
import type { QueueItem } from './types.js';

const TEST_APP_URL = 'http://127.0.0.1:9999';

function makeItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    workerId: 'worker-1',
    attemptCount: 1,
    cancelEpoch: 0,
    userId: 'user-1',
    applyTaskId: 'task-1',
    jobKey: 'job-1',
    applyUrl: 'https://example.com/job',
    title: 'Job',
    company: 'Company',
    browserLeaseId: 'lease-1',
    browserFenceToken: 'fence-1',
    browserLeaseGeneration: 1,
    ...overrides,
  } as QueueItem;
}

function parseBody(init?: RequestInit): Record<string, unknown> {
  try {
    return init?.body ? JSON.parse(String(init.body)) : {};
  } catch {
    return {};
  }
}

describe('engine capability worker gate', () => {
  let fetchCalls: { pathname: string; body: Record<string, unknown> }[] = [];

  beforeEach(() => {
    fetchCalls = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const body = parseBody(init);
      fetchCalls.push({ pathname: url.pathname, body });

      if (url.pathname === '/api/worker/engine-capability') {
        const responseCap = issueTestStagehandCapability({
          userId: String(body.userId ?? ''),
          taskId: String(body.taskId ?? ''),
          attempt: Number(body.attempt ?? 1),
          cancelEpoch: Number(body.cancelEpoch ?? 0),
          workerId: String(body.workerId ?? ''),
          leaseSnapshot: `${body.leaseId}:${body.fenceToken}:${body.generation}`,
          fenceSnapshot: `${body.leaseId}:${body.fenceToken}:${body.generation}`,
        });
        return Response.json({ success: true, capability: responseCap });
      }

      return new Response(JSON.stringify({ success: false, error: 'not found' }), { status: 404 });
    }) as unknown as typeof fetch;
    process.env.APP_URL = TEST_APP_URL;
    process.env.WORKER_SECRET = 'secret';
    process.env.STAGEHAND_ENABLED = 'true';
    process.env.SKYVERN_ENABLED = 'true';
  });

  it('STAGEHAND_ENABLED alone cannot start an engine without a per-task capability', () => {
    const item = makeItem();
    assert.equal(stagehandEngineEnabled(item), false);
  });

  it('a valid per-task Stagehand motor capability enables the engine', () => {
    const item = makeItem();
    const cap = decodeCapability(issueTestStagehandCapability({
      userId: 'user-1',
      taskId: 'task-1',
      attempt: 1,
      cancelEpoch: 0,
      workerId: 'worker-1',
      leaseSnapshot: 'lease-1:fence-1:1',
      fenceSnapshot: 'lease-1:fence-1:1',
    }));
    assert.equal(stagehandEngineEnabled(item, cap), true);
  });

  it('stale task is rejected', () => {
    const item = makeItem();
    const cap = decodeCapability(issueTestStagehandCapability({
      userId: 'user-1',
      taskId: 'task-2',
      attempt: 1,
      cancelEpoch: 0,
      workerId: 'worker-1',
    }));
    assert.equal(stagehandEngineEnabled(item, cap), false);
  });

  it('stale attempt is rejected', () => {
    const item = makeItem();
    const cap = decodeCapability(issueTestStagehandCapability({
      userId: 'user-1',
      taskId: 'task-1',
      attempt: 2,
      cancelEpoch: 0,
      workerId: 'worker-1',
    }));
    assert.equal(stagehandEngineEnabled(item, cap), false);
  });

  it('stale cancel epoch is rejected', () => {
    const item = makeItem();
    const cap = decodeCapability(issueTestStagehandCapability({
      userId: 'user-1',
      taskId: 'task-1',
      attempt: 1,
      cancelEpoch: 1,
      workerId: 'worker-1',
    }));
    assert.equal(stagehandEngineEnabled(item, cap), false);
  });

  it('stale fence/lease is rejected', () => {
    const item = makeItem();
    const cap = decodeCapability(issueTestStagehandCapability({
      userId: 'user-1',
      taskId: 'task-1',
      attempt: 1,
      cancelEpoch: 0,
      workerId: 'worker-1',
      leaseSnapshot: 'lease-other:fence-other:99',
      fenceSnapshot: 'lease-other:fence-other:99',
    }));
    assert.equal(stagehandEngineEnabled(item, cap), false);
  });

  it('stale release is rejected', () => {
    const item = makeItem();
    const cap = decodeCapability(issueTestStagehandCapability({
      userId: 'user-1',
      taskId: 'task-1',
      attempt: 1,
      cancelEpoch: 0,
      workerId: 'worker-1',
      releaseId: 'release-other',
    }));
    assert.equal(stagehandEngineEnabled(item, cap), false);
  });

  it('stale policy version is rejected', () => {
    const item = makeItem();
    const cap = decodeCapability(issueTestStagehandCapability({
      userId: 'user-1',
      taskId: 'task-1',
      attempt: 1,
      cancelEpoch: 0,
      workerId: 'worker-1',
      policyVersion: '2024-1',
    }));
    assert.equal(stagehandEngineEnabled(item, cap), false);
  });

  it('mismatched engine is rejected (Skyvern cap for Stagehand item)', () => {
    const item = makeItem();
    const cap = decodeCapability(issueTestSkyvernCapability({
      userId: 'user-1',
      taskId: 'task-1',
      attempt: 1,
      cancelEpoch: 0,
      workerId: 'worker-1',
    }));
    assert.equal(stagehandEngineEnabled(item, cap), false);
  });

  it('requestEngineCapability calls the control plane with task/lease/worker context', async () => {
    const item = makeItem({
      browserLeaseId: 'lease-1',
      browserFenceToken: 'fence-1',
      browserLeaseGeneration: 1,
    });
    const cap = await requestEngineCapability(item, 'stagehand');
    assert.ok(cap, 'control plane should return a motor capability');
    assert.equal(stagehandEngineEnabled(item, decodeCapability(cap)), true);

    const call = fetchCalls.find((c) => c.pathname === '/api/worker/engine-capability');
    assert.ok(call);
    assert.equal(call!.body.engine, 'stagehand');
    assert.equal(call!.body.userId, 'user-1');
    assert.equal(call!.body.taskId, 'task-1');
    assert.equal(call!.body.attempt, 1);
    assert.equal(call!.body.workerId, 'worker-1');
    assert.equal(call!.body.leaseId, 'lease-1');
    assert.equal(call!.body.fenceToken, 'fence-1');
    assert.equal(call!.body.generation, 1);
  });

  it('requestEngineCapability returns undefined when the control plane denies', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/api/worker/engine-capability') {
        return Response.json({ success: false, error: 'MOTOR_HANDOFF_FENCE_REJECTED' }, { status: 409 });
      }
      return new Response(JSON.stringify({ success: false, error: 'not found' }), { status: 404 });
    }) as unknown as typeof fetch;

    const item = makeItem();
    const cap = await requestEngineCapability(item, 'stagehand');
    assert.equal(cap, undefined);
  });

  it('requestEngineCapability returns undefined when required task/lease fields are missing', async () => {
    const item = makeItem({ applyTaskId: undefined, browserLeaseId: undefined });
    const cap = await requestEngineCapability(item, 'stagehand');
    assert.equal(cap, undefined);
    const call = fetchCalls.find((c) => c.pathname === '/api/worker/engine-capability');
    assert.equal(call, undefined);
  });

  it('env runtime capability is not accepted as worker authority', () => {
    const item = makeItem();
    const cap = issueTestStagehandCapability({
      userId: 'user-1',
      taskId: 'task-1',
      attempt: 1,
      cancelEpoch: 0,
      workerId: 'worker-1',
    });
    process.env.NEXUS_STAGEHAND_CAPABILITY = cap;
    try {
      assert.equal(stagehandEngineEnabled(item), false, 'env capability must not be used when item has no motor capability');
    } finally {
      delete process.env.NEXUS_STAGEHAND_CAPABILITY;
    }
  });
});
