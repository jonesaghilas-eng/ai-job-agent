import assert from 'node:assert/strict';
import { test } from 'node:test';
import { POST } from './route';

test('pairing redeem rejects insecure non-loopback transport before reading a token', async () => {
  const response = await POST(new Request('http://100.64.0.10:3210/api/v1/devices/pairing/redeem', {
    method: 'POST',
    headers: {
      host: '100.64.0.10:3210',
      origin: 'http://100.64.0.10:3210',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ token: 'a'.repeat(43) }),
  }));
  assert.equal(response.status, 426);
  assert.equal((await response.json()).error, 'HTTPS_REQUIRED');
});

test('pairing redeem validates token type and size without throwing', async () => {
  const response = await POST(new Request('http://127.0.0.1:3210/api/v1/devices/pairing/redeem', {
    method: 'POST',
    headers: {
      host: '127.0.0.1:3210',
      origin: 'http://127.0.0.1:3210',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ token: 1234, deviceName: 99 }),
  }));
  assert.equal(response.status, 400);
});

