import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const GMAIL_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
].join(' ');

function callbackUrl(): string {
  return process.env.GOOGLE_REDIRECT_URI ?? 'http://localhost:3210/api/gmail/callback';
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const callback = new URL(callbackUrl());
  // OAuth state lives in a host-scoped cookie. The desktop API is reachable as
  // both 127.0.0.1 and localhost, but Google returns to the configured callback
  // host. Canonicalize before creating state so the callback can always read it.
  // Next.js may normalize req.url to localhost internally, so use the original
  // Host header when deciding where the browser's cookie is actually scoped.
  const requestHostname = (req.headers.get('host') ?? url.host)
    .replace(/^\[/, '')
    .replace(/\](:\d+)?$/, '')
    .replace(/:\d+$/, '');
  if (
    callback.hostname === 'localhost' &&
    (requestHostname === '127.0.0.1' || requestHostname === '::1')
  ) {
    const canonical = new URL(url);
    canonical.protocol = callback.protocol;
    canonical.hostname = 'localhost';
    canonical.port = callback.port;
    return NextResponse.redirect(canonical);
  }

  await getCurrentUser();

  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    return NextResponse.redirect(new URL('/profile?gmail=missing_google_client', req.url));
  }

  const next = url.searchParams.get('next') || '/profile';
  const state = crypto.randomBytes(24).toString('base64url');
  const secureCookie = url.protocol === 'https:';

  const google = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  google.searchParams.set('client_id', clientId);
  google.searchParams.set('redirect_uri', callbackUrl());
  google.searchParams.set('response_type', 'code');
  google.searchParams.set('scope', GMAIL_SCOPES);
  google.searchParams.set('access_type', 'offline');
  google.searchParams.set('prompt', 'consent select_account');
  google.searchParams.set('include_granted_scopes', 'false');
  google.searchParams.set('state', state);

  const res = NextResponse.redirect(google);
  res.cookies.set('gmail_oauth_state', state, {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureCookie,
    path: '/',
    maxAge: 10 * 60,
  });
  res.cookies.set('gmail_oauth_next', next.startsWith('/') ? next : '/profile', {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureCookie,
    path: '/',
    maxAge: 10 * 60,
  });
  return res;
}
