import type { User } from '@prisma/client';
import { getCurrentUser } from './auth';
import { setTenant } from './tenant';

/**
 * Establish a per-request tenant context for a route handler.
 *
 * getCurrentUser() resolves the local user and calls setTenant() (enterWith),
 * which sets the context for the remainder of the async chain. We re-call
 * setTenant here as a belt-and-suspenders measure because Turbopack's
 * AsyncLocalStorage polyfill can drop the context across await boundaries
 * in some code paths.
 */
export async function withUser<T>(fn: (user: User) => Promise<T>): Promise<T> {
  const user = await getCurrentUser();
  // Re-establish tenant context — enterWith is idempotent and ensures the
  // context is set even if getCurrentUser's enterWith was lost.
  setTenant(user.id);
  return fn(user);
}
