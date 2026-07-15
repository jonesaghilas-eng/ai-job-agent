import { workerBearerStatus } from './request-security';

/**
 * Shared-secret auth for the local browser worker.
 *
 * The worker authenticates every callback with `WORKER_SECRET` (Bearer). The
 * worker never holds provider keys or the CV — it only does browser mechanics —
 * so this secret just gates the worker↔app channel. Returns null when OK, or a
 * Response to return when unauthorized.
 */
export function checkWorkerAuth(req: Request): Response | null {
  const status = workerBearerStatus(req.headers);
  if (status === 'DISABLED') {
    return Response.json(
      { success: false, error: 'Worker channel disabled (WORKER_SECRET not set)' },
      { status: 503 },
    );
  }
  if (status !== 'VALID') return Response.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  return null;
}
