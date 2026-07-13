import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import {
  loadWorkerState,
  saveWorkerState,
  deleteWorkerState,
  loadAllWorkerState,
  initWorkerState,
  flushWorkerState,
  WORKER_STATE_KEYS,
  registerHydration,
} from './worker-state.js';

const apiState = new Map<string, unknown>();
let fetchCount = 0;

async function mockFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  fetchCount++;
  const url = new URL(typeof input === 'string' ? input : input.toString());

  if (url.pathname !== '/api/worker/state') {
    return new Response(JSON.stringify({ success: false, error: 'not found' }), { status: 404 });
  }

  if (init?.method === 'POST') {
    const body = JSON.parse(String(init.body ?? '{}'));
    apiState.set(body.key, body.value);
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }

  if (init?.method === 'DELETE') {
    const body = JSON.parse(String(init.body ?? '{}'));
    apiState.delete(body.key);
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }

  const key = url.searchParams.get('key');
  const value = key ? (apiState.has(key) ? apiState.get(key) : null) : null;
  return new Response(JSON.stringify({ success: true, value }), { status: 200 });
}

beforeEach(async () => {
  await flushWorkerState();
  apiState.clear();
  fetchCount = 0;
  globalThis.fetch = mockFetch as unknown as typeof fetch;
  await Promise.all(WORKER_STATE_KEYS.map((key) => deleteWorkerState(key).catch(() => {})));
  apiState.clear();
  fetchCount = 0;
});

describe('worker-state', () => {
  it('loads a missing key as null and caches the result', async () => {
    const value = await loadWorkerState<number>('skyvern:cooldown');
    assert.strictEqual(value, null);
    assert.strictEqual(fetchCount, 1);

    const again = await loadWorkerState<number>('skyvern:cooldown');
    assert.strictEqual(again, null);
    assert.strictEqual(fetchCount, 1); // cache hit
  });

  it('saves a value and flushes it to the API', async () => {
    const savePromise = saveWorkerState('skyvern:cooldown', 12345);
    await flushWorkerState();
    await savePromise;

    assert.strictEqual(fetchCount, 1);
    assert.strictEqual(apiState.get('skyvern:cooldown'), 12345);

    const value = await loadWorkerState<number>('skyvern:cooldown');
    assert.strictEqual(value, 12345);
    assert.strictEqual(fetchCount, 1); // cache hit
  });

  it('deletes a value', async () => {
    await saveWorkerState('skyvern:cooldown', 999);
    await flushWorkerState();
    fetchCount = 0;

    await deleteWorkerState('skyvern:cooldown');
    assert.strictEqual(apiState.has('skyvern:cooldown'), false);

    const value = await loadWorkerState<number>('skyvern:cooldown');
    assert.strictEqual(value, null);
    assert.strictEqual(fetchCount, 2); // DELETE then GET
  });

  it('loads all known keys', async () => {
    apiState.set('skyvern:cooldown', 100);
    apiState.set('stagehand:cooldown', 200);
    apiState.set('browserbase:cooldown', 300);
    apiState.set('skyvern:runs', { jobA: 123 });

    await initWorkerState();
    const all = await loadAllWorkerState();

    assert.strictEqual(all['skyvern:cooldown'], 100);
    assert.strictEqual(all['stagehand:cooldown'], 200);
    assert.strictEqual(all['browserbase:cooldown'], 300);
    assert.deepStrictEqual(all['skyvern:runs'], { jobA: 123 });
  });

  it('cooldowns survive across loads', async () => {
    await saveWorkerState('skyvern:cooldown', 1000);
    await saveWorkerState('stagehand:cooldown', 2000);
    await saveWorkerState('browserbase:cooldown', 3000);
    await flushWorkerState();

    // Clear the in-memory cache and reload from the mocked API.
    await Promise.all(['skyvern:cooldown', 'stagehand:cooldown', 'browserbase:cooldown'].map((key) => deleteWorkerState(key)));
    assert.strictEqual(apiState.size, 0);

    apiState.set('skyvern:cooldown', 1000);
    apiState.set('stagehand:cooldown', 2000);
    apiState.set('browserbase:cooldown', 3000);

    await initWorkerState();

    assert.strictEqual(await loadWorkerState<number>('skyvern:cooldown'), 1000);
    assert.strictEqual(await loadWorkerState<number>('stagehand:cooldown'), 2000);
    assert.strictEqual(await loadWorkerState<number>('browserbase:cooldown'), 3000);
  });

  it('initWorkerState triggers hydration callbacks for persisted state', async () => {
    let hydrated: unknown;
    registerHydration('skyvern:cooldown', (value) => {
      hydrated = value;
    });

    apiState.set('skyvern:cooldown', 12345);
    await initWorkerState();

    assert.strictEqual(hydrated, 12345);
  });
});
