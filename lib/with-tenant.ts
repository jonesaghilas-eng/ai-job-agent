import type { User } from '@prisma/client';
import { getCurrentUser } from './auth';
import { runWithTenant } from './tenant';

/**
 * Establish a per-request tenant context for a route handler.
 *
 * The callback is wrapped in AsyncLocalStorage rather than relying on mutable
 * process state. If the context is ever lost, tenant-model access fails closed.
 */
export async function withUser<T>(fn: (user: User) => Promise<T>): Promise<T> {
  const user = await getCurrentUser();
  return runWithTenant(user.id, () => fn(user));
}
