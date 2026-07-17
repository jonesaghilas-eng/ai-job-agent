import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { POST } from './route';

const originalWorkerSecret = process.env.WORKER_SECRET;
const secret = 'email-effect-test-secret';

function request(body: unknown, authorized = true): Request {
  return new Request('http://localhost:3210/api/worker/email-apply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authorized ? { Authorization: `Bearer ${secret}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe('worker email side-effect boundary', () => {
  beforeEach(() => {
    process.env.WORKER_SECRET = secret;
  });

  it('requires worker authentication', async () => {
    assert.equal((await POST(request({ jobKey: 'job-1', email: 'jobs@example.se' }, false))).status, 401);
  });

  it('performs no lookup or send without an EMAIL_SEND grant and exact fence binding', async () => {
    const response = await POST(request({ jobKey: 'job-1', email: 'jobs@example.se' }));
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      success: true,
      status: 'not_sent',
      reason: 'email_send_grant_required',
    });
  });

  it('rejects free text instead of extracting an address from it', async () => {
    const response = await POST(request({
      jobKey: 'job-1',
      email: 'Kontakta oss via jobs@example.se för mer info',
    }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'A verified recipient is required');
  });
});

after(() => {
  if (originalWorkerSecret === undefined) delete process.env.WORKER_SECRET;
  else process.env.WORKER_SECRET = originalWorkerSecret;
});
