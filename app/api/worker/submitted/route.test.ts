import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { POST } from './route';

const originalWorkerSecret = process.env.WORKER_SECRET;
const secret = 'submission-route-test-secret';

function request(body: string, authorized = true): Request {
  return new Request('http://localhost:3210/api/worker/submitted', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authorized ? { Authorization: `Bearer ${secret}` } : {}),
    },
    body,
  });
}

describe('worker submitted input boundary', () => {
  beforeEach(() => {
    process.env.WORKER_SECRET = secret;
  });

  it('requires worker authentication before accepting evidence', async () => {
    const response = await POST(request(JSON.stringify({ jobKey: 'job-1' }), false));
    assert.equal(response.status, 401);
  });

  it('rejects malformed JSON', async () => {
    const response = await POST(request('{'));
    assert.equal(response.status, 400);
  });

  it('rejects non-array evidence before touching submission state', async () => {
    const response = await POST(request(JSON.stringify({ jobKey: 'job-1', evidence: {} })));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'evidence must be an array');
  });

  it('requires a job key', async () => {
    const response = await POST(request(JSON.stringify({ grantToken: 'token' })));
    assert.equal(response.status, 400);
  });
});

after(() => {
  if (originalWorkerSecret === undefined) delete process.env.WORKER_SECRET;
  else process.env.WORKER_SECRET = originalWorkerSecret;
});
