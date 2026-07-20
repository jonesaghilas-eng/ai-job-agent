/**
 * Worker state persistence: small, durable runtime state backed by the app API.
 *
 * Keeps an in-memory cache so hot paths (cooldown checks) never hit the app on
 * every loop, but writes are flushed through the API with a short debounce so
 * state survives worker restarts.
 */
import { api } from './api-client.js';
import { logger } from './logger.js';
const log = logger('worker-state');

export const WORKER_STATE_KEYS = [
  'skyvern:cooldown',
  'skyvern:runs',
  'stagehand:cooldown',
] as const;

export type WorkerStateKey = (typeof WORKER_STATE_KEYS)[number];

const cache = new Map<string, unknown>();
const dirty = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushPromise: Promise<void> | null = null;
let flushResolve: () => void = () => {};
let flushReject: (e: unknown) => void = () => {};

const hydrators = new Map<string, Array<(value: unknown) => void>>();

/** Register a callback that is invoked when the persisted value for `key` is loaded. */
export function registerHydration(key: string, fn: (value: unknown) => void): void {
  const list = hydrators.get(key) ?? [];
  list.push(fn);
  hydrators.set(key, list);
}

function hydrate(key: string, value: unknown): void {
  const list = hydrators.get(key);
  if (!list) return;
  for (const fn of list) {
    try {
      fn(value);
    } catch (e) {
      log.error({
        message: `hydration failed for ${key}`,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

/** Load a single key from the app, using the in-memory cache after the first load. */
export async function loadWorkerState<T>(key: string): Promise<T | null> {
  if (cache.has(key)) return cache.get(key) as T;
  const res = await api<{ value: T | null }>(`/api/worker/state?key=${encodeURIComponent(key)}`);
  const value = res.value ?? null;
  cache.set(key, value);
  return value as T;
}

/** Queue a key to be saved, then flush to the API after a short debounce. */
export function saveWorkerState(key: string, value: unknown): Promise<void> {
  cache.set(key, value);
  dirty.add(key);
  if (!flushPromise) {
    flushPromise = new Promise<void>((resolve, reject) => {
      flushResolve = resolve;
      flushReject = reject;
    });
  }
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushWorkerState();
  }, 500);
  return flushPromise;
}

/** Delete a key from both the cache and durable storage. */
export async function deleteWorkerState(key: string): Promise<void> {
  cache.delete(key);
  dirty.delete(key);
  await api('/api/worker/state', { method: 'DELETE', body: JSON.stringify({ key }) });
}

/** Load all known worker-state keys from the app. */
export async function loadAllWorkerState(): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  await Promise.all(
    WORKER_STATE_KEYS.map(async (key) => {
      result[key] = await loadWorkerState(key);
    }),
  );
  return result;
}

/** Load all known keys and push them back into module-level in-memory variables. */
export async function initWorkerState(): Promise<void> {
  const all = await loadAllWorkerState();
  for (const key of WORKER_STATE_KEYS) {
    hydrate(key, all[key]);
  }
}

/** Flush pending writes to the API immediately. */
export async function flushWorkerState(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const keys = Array.from(dirty);
  if (keys.length === 0) return;
  dirty.clear();
  try {
    await Promise.all(
      keys.map(async (key) => {
        await api('/api/worker/state', { method: 'POST', body: JSON.stringify({ key, value: cache.get(key) }) });
      }),
    );
    flushResolve();
  } catch (e) {
    flushReject(e);
    throw e;
  } finally {
    flushPromise = null;
    flushResolve = () => {};
    flushReject = () => {};
  }
}
