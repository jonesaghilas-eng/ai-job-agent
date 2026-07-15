import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { POST } from './route';

const originalWorkerSecret = process.env.WORKER_SECRET;
const secret = 'submission-route-test-secret';

function request(body: string, authorized = true): Request {
  return new Request('http://localhost:3210/api/worker/claim-submit', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authorized ? { Authorization: `Bearer ${secret}` } : {}),
    },
    body,
  });
}

describe('worker claim-submit input boundary', () => {
  beforeEach(() => {
    process.env.WORKER_SECRET = secret;
  });

  it('requires worker authentication before parsing a claim', async () => {
    const response = await POST(request(JSON.stringify({ jobKey: 'job-1' }), false));
    assert.equal(response.status, 401);
  });

  it('rejects an invalid attempt snapshot before touching state', async () => {
    const response = await POST(request(JSON.stringify({ jobKey: 'job-1', attempt: -1 })));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'Invalid attempt');
  });

  it('requires a job key', async () => {
    const response = await POST(request(JSON.stringify({ auto: true })));
    assert.equal(response.status, 400);
  });

  it('requires a positive browser lease generation before touching state', async () => {
    const response = await POST(request(JSON.stringify({ jobKey: 'job-1', browserLeaseGeneration: 0 })));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'Invalid browserLeaseGeneration');
  });
});

after(() => {
  if (originalWorkerSecret === undefined) delete process.env.WORKER_SECRET;
  else process.env.WORKER_SECRET = originalWorkerSecret;
});
