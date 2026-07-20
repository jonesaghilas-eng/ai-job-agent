import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { NextRequest } from 'next/server';
import { proxy } from '../proxy';
import {
  DESKTOP_BOOTSTRAP_HEADER,
  NATIVE_APP_ORIGIN,
  NATIVE_ORIGIN_HEADER,
} from './request-security';

const originalBootstrap = process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN;
const originalWorker = process.env.WORKER_SECRET;
const bootstrap = 'native-bootstrap-secret-longer-than-thirty-two-characters';
const worker = 'worker-secret-for-proxy-tests';

before(() => {
  process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN = bootstrap;
  process.env.WORKER_SECRET = worker;
});

after(() => {
  if (originalBootstrap === undefined) delete process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN;
  else process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN = originalBootstrap;
  if (originalWorker === undefined) delete process.env.WORKER_SECRET;
  else process.env.WORKER_SECRET = originalWorker;
});

test('direct loopback API request is not owner authentication', async () => {
  const response = await proxy(new NextRequest('http://127.0.0.1:3210/api/profile'));
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, 'UNAUTHENTICATED');
});

test('legacy device cookies cannot become an owner-auth fallback in single-user v1', async () => {
  const response = await proxy(new NextRequest('http://127.0.0.1:3210/api/profile', {
    headers: { cookie: 'nexus_device_session=legacy-active-session' },
  }));
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, 'UNAUTHENTICATED');
});

test('native Keychain bootstrap allows same-origin mutation', async () => {
  const response = await proxy(new NextRequest('http://127.0.0.1:3210/api/profile', {
    method: 'POST',
    headers: {
      host: '127.0.0.1:3210',
      origin: NATIVE_APP_ORIGIN,
      'sec-fetch-site': 'same-origin',
      [DESKTOP_BOOTSTRAP_HEADER]: bootstrap,
      [NATIVE_ORIGIN_HEADER]: NATIVE_APP_ORIGIN,
    },
  }));
  assert.equal(response.status, 200);
});

test('native bootstrap is rejected on a non-loopback host', async () => {
  const response = await proxy(new NextRequest('https://evil.example/api/profile', {
    headers: {
      host: 'evil.example',
      [DESKTOP_BOOTSTRAP_HEADER]: bootstrap,
      [NATIVE_ORIGIN_HEADER]: NATIVE_APP_ORIGIN,
    },
  }));
  assert.equal(response.status, 401);
});

test('worker route requires the worker bearer even on loopback', async () => {
  const denied = await proxy(new NextRequest('http://127.0.0.1:3210/api/worker/queue'));
  assert.equal(denied.status, 401);
  const allowed = await proxy(new NextRequest('http://127.0.0.1:3210/api/worker/queue', {
    headers: { authorization: `Bearer ${worker}` },
  }));
  assert.equal(allowed.status, 200);
});

test('readiness accepts only the exact worker capability or normal owner auth', async () => {
  const missing = await proxy(new NextRequest('http://127.0.0.1:3210/api/readiness'));
  assert.equal(missing.status, 401);

  const invalid = await proxy(new NextRequest('http://127.0.0.1:3210/api/readiness', {
    headers: { authorization: 'Bearer wrong' },
  }));
  assert.equal(invalid.status, 401);

  const allowed = await proxy(new NextRequest('http://127.0.0.1:3210/api/readiness', {
    headers: { authorization: `Bearer ${worker}` },
  }));
  assert.equal(allowed.status, 200);
});

test('public pairing redeem still rejects cross-site POST', async () => {
  const response = await proxy(new NextRequest('https://nexus.test/api/v1/devices/pairing/redeem', {
    method: 'POST',
    headers: { host: 'nexus.test', origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' },
  }));
  assert.equal(response.status, 403);
});
