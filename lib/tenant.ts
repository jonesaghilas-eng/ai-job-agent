import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-request tenant context. Holds the current user's id so the Prisma
 * extension (lib/db.ts) can automatically scope every tenant-model query — and
 * THROW if a tenant model is touched with no context, so a forgotten scope is a
 * loud error instead of a silent cross-user data leak.
 *
 * userId === null is an explicit "operator" context (background/worker paths
 * that legitimately span users); queries run unscoped there.
 *
 * There is deliberately no process-global fallback. A fallback can let one
 * overlapping request inherit another user's authority after an async-context
 * loss. Missing context therefore fails closed in the Prisma extension.
 *
 * The AsyncLocalStorage instance is resolved from globalThis on every call.
 * Next.js server bundling can inline this module into multiple chunks; a
 * module-level storage variable would create divergent instances and break
 * tenant isolation at runtime. Using a single lazy getter avoids that.
 */
export type TenantStore = { userId: string | null };

const GLOBAL_KEY = '__nexusTenantStorage__' as const;

function getStorage(): AsyncLocalStorage<TenantStore> {
  const globalRef = globalThis as unknown as Record<string, unknown>;
  let storage = globalRef[GLOBAL_KEY] as AsyncLocalStorage<TenantStore> | undefined;
  if (!storage) {
    storage = new AsyncLocalStorage<TenantStore>();
    globalRef[GLOBAL_KEY] = storage;
  }
  return storage;
}

/** Set the tenant for the remainder of the current async chain (per request). */
export function setTenant(userId: string): void {
  getStorage().enterWith({ userId });
}

/** Mark the rest of this chain as operator (worker/cron) — queries run unscoped. */
export function setOperator(): void {
  getStorage().enterWith({ userId: null });
}

/** Run `fn` scoped to a specific user (e.g. cron iterating users). */
export function runWithTenant<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  return getStorage().run({ userId }, fn);
}

/** Run `fn` as an operator — tenant models are NOT auto-scoped (worker/cron). */
export function runAsOperator<T>(fn: () => Promise<T>): Promise<T> {
  return getStorage().run({ userId: null }, fn);
}

/** The current request/task-local store. Missing context always fails closed. */
export function tenantStore(): TenantStore | undefined {
  return getStorage().getStore();
}
