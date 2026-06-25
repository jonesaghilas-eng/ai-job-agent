import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

/**
 * App auth gate (single-user). Next 16 renamed Middleware → Proxy; this file
 * must be named `proxy.ts` with a `proxy` export to run.
 *
 * The app is single-user and otherwise open to anyone with the URL. This gates
 * every page + API behind HTTP Basic Auth against APP_PASSWORD, so the deployed
 * site doesn't expose the CV, runs, or provider budget. Two carve-outs:
 *   - `/api/health` and `/api/worker/*` are public at this layer
 *     (worker routes carry their own WORKER_SECRET auth).
 *   - Vercel Cron is allowed through via `Authorization: Bearer <CRON_SECRET>`
 *     so the scheduled run still fires without a browser login.
 *
 * If APP_PASSWORD is unset, the gate is disabled (fail-open) so the app is never
 * bricked before the env var is configured.
 */

const PUBLIC_PREFIXES = ['/api/health', '/api/worker'];

function constantEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) return NextResponse.next();

  const auth = req.headers.get('authorization') ?? '';

  // Vercel Cron bypass (it sends Bearer CRON_SECRET to the scheduled route).
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && constantEq(auth, `Bearer ${cronSecret}`)) return NextResponse.next();

  const appPassword = process.env.APP_PASSWORD;
  if (!appPassword) return NextResponse.next(); // gate disabled until configured

  if (auth.startsWith('Basic ')) {
    try {
      const decoded = atob(auth.slice(6));
      const pass = decoded.slice(decoded.indexOf(':') + 1);
      if (constantEq(pass, appPassword)) return NextResponse.next();
    } catch {
      // fall through to 401
    }
  }

  return new NextResponse('Authentication required', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="Nexus", charset="UTF-8"' },
  });
}

export const config = {
  // Everything except Next static assets + favicon.
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
