import { prisma } from './db';
import { runAsOperator, runWithTenant } from './tenant';

/**
 * Worker requests are authenticated by WORKER_SECRET, not a user session, so they
 * have no tenant context. Writing under a plain operator context would create
 * rows (events, intents, waitpoints) with an empty `user_id` — orphaning them.
 *
 * Resolve the job's owner (cross-user, as operator) and run `fn` scoped to that
 * tenant, so anything created inside is correctly attributed. Returns `null` when
 * the job doesn't exist (callers map that to 404).
 */
export async function withJobOwner<T>(
  jobKey: string,
  fn: (userId: string) => Promise<T>,
): Promise<T | null> {
  const job = await runAsOperator(
    async () => await prisma.job.findUnique({ where: { id: jobKey }, select: { user_id: true } }),
  );
  if (!job) return null;
  return runWithTenant(job.user_id, () => fn(job.user_id));
}
