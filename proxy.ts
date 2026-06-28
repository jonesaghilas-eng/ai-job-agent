import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

/**
 * Auth gate (Next 16 renamed Middleware → Proxy; this file must be `proxy.ts`
 * with a `proxy` export to run). Refreshes the Supabase session on every request
 * and redirects unauthenticated page visits to /signin (APIs get a 401).
 *
 * Carve-outs: Supabase auth callback, the sign-in page, /api/health and
 * /api/worker/* (own WORKER_SECRET). Vercel Cron is allowed via Bearer CRON_SECRET.
 */

const PUBLIC_PREFIXES = ['/auth/callback', '/signin', '/api/health', '/api/worker'];

function constantEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// The one stable production host. Auth cookies are per-domain, so we keep every
// production visit on this host — otherwise per-deploy URLs each look "logged out"
// and the user has to sign in again and again.
const CANONICAL_HOST = process.env.CANONICAL_HOST || 'ai-job-agent-rouge.vercel.app';

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Canonicalize the host in production only (never touch previews/localhost, and
  // never server-to-server /api calls from the worker/cron). Keeps the session
  // alive across visits by always landing on one domain.
  const host = req.headers.get('host');
  if (
    process.env.VERCEL_ENV === 'production' &&
    host &&
    host !== CANONICAL_HOST &&
    !host.includes('localhost') &&
    !pathname.startsWith('/api/')
  ) {
    const url = new URL(req.url);
    url.host = CANONICAL_HOST;
    url.protocol = 'https:';
    return NextResponse.redirect(url, 308);
  }

  if (PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) return NextResponse.next();

  // Vercel Cron bypass (sends Bearer CRON_SECRET to the scheduled route).
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.get('authorization') ?? '';
  if (cronSecret && constantEq(authHeader, `Bearer ${cronSecret}`)) return NextResponse.next();

  // Refresh the Supabase session and read the user. Cookie writes are mirrored
  // onto the response so the refreshed session persists.
  let res = NextResponse.next({ request: req });
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return req.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => req.cookies.set(name, value));
          res = NextResponse.next({ request: req });
          cookiesToSet.forEach(({ name, value, options }) => res.cookies.set(name, value, options));
        },
      },
    },
  );
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (user) return res;

  if (pathname.startsWith('/api/')) {
    return NextResponse.json({ success: false, error: 'UNAUTHENTICATED' }, { status: 401 });
  }
  const signin = new URL('/signin', req.url);
  signin.searchParams.set('next', pathname);
  return NextResponse.redirect(signin);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
