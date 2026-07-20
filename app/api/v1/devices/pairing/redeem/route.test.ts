import assert from 'node:assert/strict';
import { test } from 'node:test';
import { POST } from './route';

test('pairing redeem is disabled for remote single-user v1', async () => {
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
  assert.equal(response.status, 410);
  assert.equal((await response.json()).error, 'REMOTE_PAIRING_NOT_SUPPORTED_IN_SINGLE_USER_V1');
});

test('pairing redeem stays disabled on loopback', async () => {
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
  assert.equal(response.status, 410);
});
