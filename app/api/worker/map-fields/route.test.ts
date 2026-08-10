import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { POST } from './route';

const originalWorkerSecret = process.env.WORKER_SECRET;
const secret = 'map-fields-route-test-secret';

function request(body: unknown, workerId = 'worker-1'): Request {
  return new Request('http://127.0.0.1:3210/api/worker/map-fields', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${secret}`,
      'x-worker-id': workerId,
    },
    body: JSON.stringify(body),
  });
}

describe('worker form mapping authority boundary', () => {
  beforeEach(() => {
    process.env.WORKER_SECRET = secret;
  });

  it('rejects mapping without the browser fence before reading tenant state', async () => {
    const response = await POST(request({
      jobKey: 'job-1',
      applyTaskId: 'task-1',
      attemptCount: 1,
      workerId: 'worker-1',
      cancelEpoch: 0,
      fields: [],
    }));
    assert.equal(response.status, 400);
  });

  it('rejects a worker identity mismatch before reading tenant state', async () => {
    const response = await POST(request({
      jobKey: 'job-1',
      applyTaskId: 'task-1',
      attemptCount: 1,
      workerId: 'stale-worker',
      cancelEpoch: 0,
      browserLeaseId: 'lease-1',
      browserFenceToken: 'fence-1',
      browserLeaseGeneration: 1,
      fields: [],
    }));
    assert.equal(response.status, 400);
  });
});

after(() => {
  if (originalWorkerSecret === undefined) delete process.env.WORKER_SECRET;
  else process.env.WORKER_SECRET = originalWorkerSecret;
});
