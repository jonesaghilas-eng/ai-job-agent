import type { User } from '@prisma/client';
import { getCurrentUser } from './auth';
import { runWithTenant } from './tenant';

/**
 * Establish a RELIABLE per-request tenant context for a route handler.
 *
 * getCurrentUser() sets the context via AsyncLocalStorage.enterWith(), which does
 * NOT reliably survive the `await` back into the handler on the serverless
 * runtime (and can bleed across reused instances). That left tenant-model queries
 * running with no context, tripping the isolation guard in lib/db.ts (500s).
 *
 * Wrapping the handler body in runWithTenant() (storage.run) makes the context
 * cover every query in the callback, reliably. Resolve the user first (the User
 * table is not tenant-scoped, so that read is safe outside the scope), then run
 * the body inside the user's tenant scope.
 */
export function withUser<T>(fn: (user: User) => Promise<T>): Promise<T> {
  return getCurrentUser().then((user) => runWithTenant(user.id, () => fn(user)));
}
