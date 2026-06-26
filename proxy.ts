import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

/**
 * Auth gate (Next 16 renamed Middleware → Proxy; this file must be `proxy.ts`
 * with a `proxy` export to run).
 *
 * This is a *cheap UX gate*: it checks only for the presence of an Auth.js
 * session cookie and redirects unauthenticated page visits to /signin. It does
 * NOT validate the session here — that would need Prisma, which can't run at the
 * edge. Real authorization is enforced per-request by `getCurrentUser()` (Node
 * runtime, validates the DB session). API routes without a session are left to
 * that check, except a fast 401 for app APIs.
 *
 * Carve-outs: Auth.js routes, the sign-in page, /api/health, and /api/worker/*
 * (own WORKER_SECRET). Vercel Cron is allowed via Bearer CRON_SECRET.
 */

const PUBLIC_PREFIXES = ['/api/auth', '/signin', '/api/health', '/api/worker'];

// Auth.js v5 session cookie names (prod uses the __Secure- prefix on https).
const SESSION_COOKIES = ['authjs.session-token', '__Secure-authjs.session-token'];

function constantEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) return NextResponse.next();

  // Vercel Cron bypass (sends Bearer CRON_SECRET to the scheduled route).
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.get('authorization') ?? '';
  if (cronSecret && constantEq(authHeader, `Bearer ${cronSecret}`)) return NextResponse.next();

  const hasSession = SESSION_COOKIES.some((c) => req.cookies.has(c));
  if (hasSession) return NextResponse.next();

  // API calls get a fast 401; page navigations are redirected to sign-in.
  if (pathname.startsWith('/api/')) {
    return NextResponse.json({ success: false, error: 'UNAUTHENTICATED' }, { status: 401 });
  }
  const signin = new URL('/signin', req.url);
  signin.searchParams.set('callbackUrl', pathname);
  return NextResponse.redirect(signin);
}

export const config = {
  // Everything except Next static assets + favicon.
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
