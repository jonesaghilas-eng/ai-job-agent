import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { POST } from './route';

const originalWorkerSecret = process.env.WORKER_SECRET;
const secret = 'side-effect-route-test-secret';

function request(body: unknown, authorized = true): Request {
  return new Request('http://localhost:3210/api/worker/side-effect-grants', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authorized ? { Authorization: `Bearer ${secret}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe('worker generic side-effect grant input boundary', () => {
  beforeEach(() => {
    process.env.WORKER_SECRET = secret;
  });

  it('requires worker authentication before parsing capability input', async () => {
    assert.equal((await POST(request({}, false))).status, 401);
  });

  it('rejects FINAL_SUBMIT on the generic endpoint', async () => {
    const response = await POST(request({ action: 'issue', jobKey: 'job-1', kind: 'FINAL_SUBMIT' }));
    assert.equal(response.status, 400);
  });

  it('requires an exact durable cancellation epoch', async () => {
    const response = await POST(request({
      action: 'issue',
      jobKey: 'job-1',
      kind: 'CV_UPLOAD',
      taskId: 'task-1',
      attempt: 1,
      workerId: 'worker-1',
      leaseToken: 'token',
      browserFence: 'lease-1',
      browserLeaseGeneration: 1,
      origin: 'https://jobs.example.com',
    }));
    assert.equal(response.status, 400);
  });

  it('rejects terms without a host-derived document hash', async () => {
    const response = await POST(request({
      action: 'issue',
      jobKey: 'job-1',
      kind: 'TERMS_ACCEPT',
      taskId: 'task-1',
      attempt: 1,
      workerId: 'worker-1',
      leaseToken: 'token',
      browserFence: 'lease-1',
      browserLeaseGeneration: 1,
      cancelEpoch: 0,
      origin: 'https://jobs.example.com',
      termsUrl: 'https://jobs.example.com/terms',
      termsDocumentHash: 'not-a-hash',
    }));
    assert.equal(response.status, 400);
  });
});

after(() => {
  if (originalWorkerSecret === undefined) delete process.env.WORKER_SECRET;
  else process.env.WORKER_SECRET = originalWorkerSecret;
});
