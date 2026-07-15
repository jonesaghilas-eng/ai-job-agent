import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { POST } from './route';

const originalWorkerSecret = process.env.WORKER_SECRET;
const secret = 'browser-lease-route-test-secret';

function request(body: Record<string, unknown>, authorized = true): Request {
  return new Request('http://localhost:3210/api/worker/browser-lease', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authorized ? { Authorization: `Bearer ${secret}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

const identity = {
  userId: 'user-1',
  profileKey: 'user-1-stagehand',
  ownerTaskId: 'task-1',
};

describe('worker browser lease fencing boundary', () => {
  beforeEach(() => {
    process.env.WORKER_SECRET = secret;
  });

  it('requires worker authentication', async () => {
    const response = await POST(request({ action: 'ACQUIRE', ...identity }, false));
    assert.equal(response.status, 401);
  });

  it('requires the exact lease id, fence token and generation for renewal', async () => {
    const response = await POST(request({ action: 'RENEW', ...identity }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'BROWSER_LEASE_FENCE_REQUIRED');
  });

  it('rejects generation zero as a legacy, unfenced mutation', async () => {
    const response = await POST(request({
      action: 'RELEASE',
      ...identity,
      leaseId: 'lease-1',
      fenceToken: 'f'.repeat(43),
      generation: 0,
    }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'BROWSER_LEASE_FENCE_REQUIRED');
  });

  it('requires a valid explicit engine for an engine handoff', async () => {
    const missing = await POST(request({
      action: 'SET_ENGINE',
      ...identity,
      leaseId: 'lease-1',
      fenceToken: 'f'.repeat(43),
      generation: 1,
    }));
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).error, 'BROWSER_ENGINE_REQUIRED');

    const invalid = await POST(request({ action: 'ACQUIRE', ...identity, engine: 'LOGIN' }));
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error, 'INVALID_BROWSER_ENGINE');
  });
});

after(() => {
  if (originalWorkerSecret === undefined) delete process.env.WORKER_SECRET;
  else process.env.WORKER_SECRET = originalWorkerSecret;
});
