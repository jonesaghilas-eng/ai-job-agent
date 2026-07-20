import { timingSafeEqual } from 'node:crypto';

export const DESKTOP_BOOTSTRAP_HEADER = 'x-nexus-desktop-bootstrap';
export const NATIVE_ORIGIN_HEADER = 'x-nexus-native-origin';
export const NATIVE_APP_ORIGIN = 'nexus://app';

type HeaderReader = Pick<Headers, 'get'>;

export type WorkerBearerStatus = 'VALID' | 'INVALID' | 'DISABLED';

function constantTimeEqual(provided: string, expected: string): boolean {
  const providedBytes = Buffer.from(provided, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  return providedBytes.length === expectedBytes.length
    && timingSafeEqual(providedBytes, expectedBytes);
}

export function requestHostname(headers: HeaderReader): string | null {
  const forwardedHost = headers.get('host')?.split(',')[0]?.trim();
  if (!forwardedHost) return null;
  if (forwardedHost.startsWith('[')) {
    const end = forwardedHost.indexOf(']');
    return end > 0 ? forwardedHost.slice(1, end).toLowerCase() : null;
  }
  const colonCount = [...forwardedHost].filter((character) => character === ':').length;
  return (colonCount === 1 ? forwardedHost.slice(0, forwardedHost.lastIndexOf(':')) : forwardedHost).toLowerCase();
}

export function isLoopbackHostname(hostname: string | null | undefined): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

/**
 * Authenticate the native Swift shell. Merely reaching 127.0.0.1 is never an
 * identity signal: the caller must prove possession of the independent
 * Keychain bootstrap token and identify the private nexus:// origin.
 */
export function hasValidDesktopBootstrap(headers: HeaderReader): boolean {
  const expected = process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN?.trim() ?? '';
  const provided = headers.get(DESKTOP_BOOTSTRAP_HEADER)?.trim() ?? '';
  if (expected.length < 32 || !provided) return false;
  if (!isLoopbackHostname(requestHostname(headers))) return false;
  if (headers.get(NATIVE_ORIGIN_HEADER) !== NATIVE_APP_ORIGIN) return false;
  return constantTimeEqual(provided, expected);
}

export function workerBearerStatus(headers: HeaderReader): WorkerBearerStatus {
  const expected = process.env.WORKER_SECRET?.trim() ?? '';
  if (!expected) return 'DISABLED';
  const authorization = headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match?.[1]) return 'INVALID';
  return constantTimeEqual(match[1], expected) ? 'VALID' : 'INVALID';
}

function requestOrigin(request: Request): string | null {
  const host = request.headers.get('host')?.split(',')[0]?.trim();
  if (!host) return null;
  const protocol = new URL(request.url).protocol;
  try {
    return new URL(`${protocol}//${host}`).origin;
  } catch {
    return null;
  }
}

export type CsrfCheck = { ok: true } | { ok: false; reason: string };

/**
 * Enforce browser mutation provenance. Machine channels (worker/webhooks) are
 * authenticated separately and must not call this helper. Unsafe native calls
 * are bound to the nexus:// origin asserted by the Keychain-authenticated host;
 * any future browser channel must supply an exact same-origin Origin header.
 */
export function checkBrowserMutationSecurity(
  request: Request,
  options: { nativeAuthenticated?: boolean } = {},
): CsrfCheck {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return { ok: true };

  const fetchSite = request.headers.get('sec-fetch-site')?.toLowerCase();
  if (fetchSite === 'cross-site') return { ok: false, reason: 'CROSS_SITE_REQUEST' };
  if (fetchSite && !['same-origin', 'same-site', 'none'].includes(fetchSite)) {
    return { ok: false, reason: 'INVALID_FETCH_METADATA' };
  }

  const origin = request.headers.get('origin');
  if (options.nativeAuthenticated) {
    if (request.headers.get(NATIVE_ORIGIN_HEADER) !== NATIVE_APP_ORIGIN) {
      return { ok: false, reason: 'INVALID_NATIVE_ORIGIN' };
    }
    if (origin !== NATIVE_APP_ORIGIN) {
      return { ok: false, reason: 'ORIGIN_MISMATCH' };
    }
    return { ok: true };
  }

  const expectedOrigin = requestOrigin(request);
  if (!origin || !expectedOrigin || origin !== expectedOrigin) {
    return { ok: false, reason: 'ORIGIN_MISMATCH' };
  }
  return { ok: true };
}
