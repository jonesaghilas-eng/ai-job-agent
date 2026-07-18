import { NextRequest, NextResponse } from 'next/server';
import { findActiveDeviceSession } from './lib/device-auth';
import { DEVICE_COOKIE, verifyDeviceSession } from './lib/device-session';
import { LOCAL_MODE } from './lib/local-mode';
import {
  checkBrowserMutationSecurity,
  hasValidDesktopBootstrap,
  workerBearerStatus,
} from './lib/request-security';

const PUBLIC_PATHS = [
  '/pair',
  '/api/health',
  '/api/gmail/callback',
  '/api/v1/devices/pairing/redeem',
  '/manifest.webmanifest',
  '/sw.js',
  '/nexus-192.png',
  '/nexus-512.png',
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

async function hasActiveDeviceCookie(request: NextRequest): Promise<boolean> {
  const session = verifyDeviceSession(request.cookies.get(DEVICE_COOKIE)?.value);
  if (!session) return false;
  return Boolean(await findActiveDeviceSession(session));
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
    if (pathname === '/api/v1/devices/pairing/redeem') {
      const csrf = checkBrowserMutationSecurity(request);
      if (!csrf.ok) return apiError(403, csrf.reason);
    }
    return NextResponse.next();
  }

  const nativeAuthenticated = hasValidDesktopBootstrap(request.headers);
  let deviceAuthenticated = false;
  if (!nativeAuthenticated) {
    try {
      deviceAuthenticated = await hasActiveDeviceCookie(request);
    } catch {
      return apiError(503, 'DEVICE_SESSION_STORE_UNAVAILABLE');
    }
  }
  if (!nativeAuthenticated && !deviceAuthenticated) return unauthenticated(request);

  const csrf = checkBrowserMutationSecurity(request, { nativeAuthenticated });
  if (!csrf.ok) return apiError(403, csrf.reason);
  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
