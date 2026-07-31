import { NextRequest, NextResponse } from 'next/server';
import { LOCAL_MODE } from './lib/local-mode';
import {
  checkBrowserMutationSecurity,
  hasValidDesktopBootstrap,
  workerBearerStatus,
} from './lib/request-security';

const PUBLIC_PATHS = [
  '/pair',
  '/signin',
  '/api/health',
  '/api/gmail/callback',
  '/api/v1/auth/google/callback',
  '/api/v1/auth/google/start',
  '/api/v1/auth/google/status',
  '/api/v1/auth/profiles',
  '/api/local/open-browser',
  '/api/v1/devices/pairing/redeem',
  '/manifest.webmanifest',
  '/sw.js',
  '/nexus-192.png',
  '/nexus-512.png',
  '/_next',
];

// These routes own a separate capability/secret and must never be upgraded to
// desktop-owner identity merely because they arrived on loopback.
const MACHINE_CAPABILITY_PATHS = [
  '/api/apply/connector-import',
  '/api/outcomes/inbound',
  '/api/telegram/webhook',
];

function pathMatches(pathname: string, roots: string[]): boolean {
  return roots.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

function apiError(status: number, error: string) {
  return NextResponse.json({ success: false, error }, { status });
}

function unauthenticated(request: NextRequest) {
  if (request.nextUrl.pathname.startsWith('/api/')) return apiError(401, 'UNAUTHENTICATED');
  const pairing = request.nextUrl.clone();
  pairing.pathname = '/pair';
  pairing.search = '';
  return NextResponse.redirect(pairing);
}

/**
 * Security boundary for the local desktop server. Proxy performs optimistic
 * channel checks; route handlers still resolve and authorize the tenant.
 */
export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;

  // Readiness is consumed both by the authenticated native shell and by the
  // local service supervisor. The latter owns the independent worker
  // capability; an exact valid bearer may read this one endpoint, while an
  // invalid/missing bearer falls through to normal owner authentication.
  // In local desktop builds there is no separate native bootstrap or worker
  // secret configured yet, so the readiness route resolves the local tenant
  // itself and must still be reachable for manual/curl checks.
  if (pathname === '/api/readiness' && (LOCAL_MODE || workerBearerStatus(request.headers) === 'VALID')) {
    return NextResponse.next();
  }

  if (pathname.startsWith('/api/worker/')) {
    const worker = workerBearerStatus(request.headers);
    if (worker === 'DISABLED') return apiError(503, 'WORKER_CHANNEL_DISABLED');
    if (worker !== 'VALID') return apiError(401, 'UNAUTHORIZED_WORKER');
    return NextResponse.next();
  }

  if (pathMatches(pathname, MACHINE_CAPABILITY_PATHS)) return NextResponse.next();

  if (pathMatches(pathname, PUBLIC_PATHS)) {
    if (pathname === '/api/v1/devices/pairing/redeem' || pathname === '/api/local/open-browser') {
      const csrf = checkBrowserMutationSecurity(request);
      if (!csrf.ok) return apiError(403, csrf.reason);
    }
    return NextResponse.next();
  }

  const nativeAuthenticated = hasValidDesktopBootstrap(request.headers);
  const hasTenantSession = Boolean(request.cookies.get('nexus_user_session')?.value);
  // Single-user v1 has exactly one owner channel: the Keychain-backed native
  // bootstrap. Remote/device sessions remain disabled until a separate
  // multi-user/remote-access threat model and release gate exists.
  if (!nativeAuthenticated && !hasTenantSession) return unauthenticated(request);

  const csrf = checkBrowserMutationSecurity(request, { nativeAuthenticated });
  if (!csrf.ok) return apiError(403, csrf.reason);
  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
