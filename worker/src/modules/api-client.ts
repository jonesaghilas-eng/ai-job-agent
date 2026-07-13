/**
 * Thin API client for the Nexus app backend.
 *
 * Every worker→app call flows through `api<T>` so auth, timeouts, and error
 * normalisation happen in one place. The base URL and shared secret come from
 * the environment — the worker itself never holds provider keys.
 */

const APP_URL = (process.env.APP_URL ?? '').replace(/\/$/, '');
const WORKER_SECRET = process.env.WORKER_SECRET ?? '';

/**
 * Call the Nexus app API with automatic auth, timeout, and error handling.
 *
 * Every call is bounded (default 60 s) so a hung server can never freeze the
 * worker. Non-ok responses and `{ success: false }` payloads are both thrown
 * as errors with the server's `error` field as the message.
 */
export async function api<T>(
  path: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<T> {
  const timeoutMs = init?.timeoutMs ?? 60_000;
  const restInit = { ...(init ?? {}) };
  delete restInit.timeoutMs;
  // Always bound the call so a slow/hung server can never freeze the worker.
  const res = await fetch(`${APP_URL}${path}`, {
    ...restInit,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${WORKER_SECRET}`,
      ...(restInit?.headers ?? {}),
    },
  }).catch((e) => {
    const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : '';
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`api ${path} failed: ${msg}${cause ? ` (${cause})` : ''}`, { cause: e });
  });
  const json = (await res.json().catch(() => ({}))) as T & { success?: boolean; error?: string };
  if (!res.ok || json.success === false) {
    throw new Error(json.error ?? `Request ${path} failed (${res.status})`);
  }
  return json;
}
