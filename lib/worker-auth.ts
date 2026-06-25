import { timingSafeEqual } from 'crypto';

/**
 * Shared-secret auth for the off-Vercel browser worker (Railway).
 *
 * The worker authenticates every callback with `WORKER_SECRET` (Bearer). The
 * worker never holds provider keys or the CV — it only does browser mechanics —
 * so this secret just gates the worker↔app channel. Returns null when OK, or a
 * Response to return when unauthorized.
 */
export function checkWorkerAuth(req: Request): Response | null {
  const secret = process.env.WORKER_SECRET;
  if (!secret) {
    return Response.json(
      { success: false, error: 'Worker channel disabled (WORKER_SECRET not set)' },
      { status: 503 },
    );
  }
  const provided = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  const ok = a.length === b.length && timingSafeEqual(a, b);
  if (!ok) return Response.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  return null;
}
