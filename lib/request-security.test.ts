import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  checkBrowserMutationSecurity,
  DESKTOP_BOOTSTRAP_HEADER,
  hasValidDesktopBootstrap,
  NATIVE_APP_ORIGIN,
  NATIVE_ORIGIN_HEADER,
  workerBearerStatus,
} from './request-security';

const originalBootstrap = process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN;
const originalWorker = process.env.WORKER_SECRET;
const bootstrap = 'desktop-bootstrap-token-that-is-at-least-thirty-two-bytes';

before(() => {
  process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN = bootstrap;
  process.env.WORKER_SECRET = 'worker-channel-secret';
});

after(() => {
  if (originalBootstrap === undefined) delete process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN;
  else process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN = originalBootstrap;
  if (originalWorker === undefined) delete process.env.WORKER_SECRET;
  else process.env.WORKER_SECRET = originalWorker;
});

function nativeHeaders(extra: Record<string, string> = {}) {
  return new Headers({
    host: '127.0.0.1:3210',
    [DESKTOP_BOOTSTRAP_HEADER]: bootstrap,
    [NATIVE_ORIGIN_HEADER]: NATIVE_APP_ORIGIN,
    ...extra,
  });
}

test('native bootstrap requires secret, native origin and loopback host', () => {
  assert.equal(hasValidDesktopBootstrap(nativeHeaders()), true);
  assert.equal(hasValidDesktopBootstrap(nativeHeaders({ host: 'nexus.example' })), false);
  assert.equal(hasValidDesktopBootstrap(nativeHeaders({ [NATIVE_ORIGIN_HEADER]: 'https://evil.example' })), false);
  assert.equal(hasValidDesktopBootstrap(nativeHeaders({ [DESKTOP_BOOTSTRAP_HEADER]: `${bootstrap}x` })), false);
});

test('browser mutation security rejects cross-site and missing origins', () => {
  const crossSite = new Request('https://nexus.test/api/profile', {
    method: 'POST',
    headers: { host: 'nexus.test', origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' },
  });
  assert.deepEqual(checkBrowserMutationSecurity(crossSite), { ok: false, reason: 'CROSS_SITE_REQUEST' });

  const missingOrigin = new Request('https://nexus.test/api/profile', {
    method: 'POST',
    headers: { host: 'nexus.test', 'sec-fetch-site': 'same-origin' },
  });
  assert.deepEqual(checkBrowserMutationSecurity(missingOrigin), { ok: false, reason: 'ORIGIN_MISMATCH' });
});

test('browser mutation security accepts exact same-origin and authenticated native origins', () => {
  const sameOrigin = new Request('https://nexus.test/api/profile', {
    method: 'POST',
    headers: { host: 'nexus.test', origin: 'https://nexus.test', 'sec-fetch-site': 'same-origin' },
  });
  assert.deepEqual(checkBrowserMutationSecurity(sameOrigin), { ok: true });

  const native = new Request('http://127.0.0.1:3210/api/profile', {
    method: 'POST',
    headers: nativeHeaders({ origin: NATIVE_APP_ORIGIN, 'sec-fetch-site': 'same-origin' }),
  });
  assert.deepEqual(checkBrowserMutationSecurity(native, { nativeAuthenticated: true }), { ok: true });
});

test('worker bearer is independent from desktop bootstrap', () => {
  assert.equal(workerBearerStatus(new Headers({ authorization: 'Bearer worker-channel-secret' })), 'VALID');
  assert.equal(workerBearerStatus(new Headers({ authorization: `Bearer ${bootstrap}` })), 'INVALID');
});
