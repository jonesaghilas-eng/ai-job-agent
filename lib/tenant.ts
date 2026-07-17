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
 * The storage instance is pinned on globalThis because Next.js server bundling
 * can otherwise inline this module into multiple chunks, giving each chunk its
 * own AsyncLocalStorage and breaking tenant isolation at runtime.
 */
type TenantStore = { userId: string | null };

const GLOBAL_KEY = '__nexusTenantStorage__' as const;
const globalRef = globalThis as unknown as Record<string, unknown>;
const storage = (globalRef[GLOBAL_KEY] as AsyncLocalStorage<TenantStore>)
  ?? new AsyncLocalStorage<TenantStore>();
if (!globalRef[GLOBAL_KEY]) {
  globalRef[GLOBAL_KEY] = storage;
}

/** Set the tenant for the remainder of the current async chain (per request). */
export function setTenant(userId: string): void {
  storage.enterWith({ userId });
}

/** Mark the rest of this chain as operator (worker/cron) — queries run unscoped. */
export function setOperator(): void {
  storage.enterWith({ userId: null });
}

/** Run `fn` scoped to a specific user (e.g. cron iterating users). */
export function runWithTenant<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  return storage.run({ userId }, fn);
}

/** Run `fn` as an operator — tenant models are NOT auto-scoped (worker/cron). */
export function runAsOperator<T>(fn: () => Promise<T>): Promise<T> {
  return storage.run({ userId: null }, fn);
}

/** The current request/task-local store. Missing context always fails closed. */
export function tenantStore(): TenantStore | undefined {
  return storage.getStore();
}
