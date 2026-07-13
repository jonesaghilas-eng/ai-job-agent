import { test } from 'node:test';
import assert from 'node:assert';
import { checkWorkerAuth } from './worker-auth';

test('checkWorkerAuth rejects missing WORKER_SECRET', () => {
  const old = process.env.WORKER_SECRET;
  delete process.env.WORKER_SECRET;
  const req = new Request('http://127.0.0.1:3210/api/worker/event', {
    headers: { authorization: 'Bearer secret' },
  });
  const res = checkWorkerAuth(req);
  assert.ok(res);
  assert.strictEqual(res.status, 503);
  process.env.WORKER_SECRET = old;
});

test('checkWorkerAuth rejects wrong token', () => {
  const old = process.env.WORKER_SECRET;
  process.env.WORKER_SECRET = 'correct';
  const req = new Request('http://127.0.0.1:3210/api/worker/event', {
    headers: { authorization: 'Bearer wrong' },
  });
  const res = checkWorkerAuth(req);
  assert.ok(res);
  assert.strictEqual(res.status, 401);
  process.env.WORKER_SECRET = old;
});

test('checkWorkerAuth accepts correct token', () => {
  const old = process.env.WORKER_SECRET;
  process.env.WORKER_SECRET = 'correct';
  const req = new Request('http://127.0.0.1:3210/api/worker/event', {
    headers: { authorization: 'Bearer correct' },
  });
  const res = checkWorkerAuth(req);
  assert.strictEqual(res, null);
  process.env.WORKER_SECRET = old;
});

test('checkWorkerAuth uses timing-safe comparison (same length)', () => {
  const old = process.env.WORKER_SECRET;
  process.env.WORKER_SECRET = 'secret-token';
  const req = new Request('http://127.0.0.1:3210/api/worker/event', {
    headers: { authorization: 'Bearer secreu-token' },
  });
  const res = checkWorkerAuth(req);
  assert.ok(res);
  assert.strictEqual(res.status, 401);
  process.env.WORKER_SECRET = old;
});
