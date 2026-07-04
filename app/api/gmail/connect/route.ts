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

function callbackUrl(req: Request): string {
  return new URL('/api/gmail/callback', req.url).href;
}

export async function GET(req: Request) {
  await getCurrentUser();

  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    return NextResponse.redirect(new URL('/profile?gmail=missing_google_client', req.url));
  }

  const url = new URL(req.url);
  const next = url.searchParams.get('next') || '/profile';
  const state = crypto.randomBytes(24).toString('base64url');

  const google = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  google.searchParams.set('client_id', clientId);
  google.searchParams.set('redirect_uri', callbackUrl(req));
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
    secure: true,
    path: '/',
    maxAge: 10 * 60,
  });
  res.cookies.set('gmail_oauth_next', next.startsWith('/') ? next : '/profile', {
    httpOnly: true,
    sameSite: 'lax',
    secure: true,
    path: '/',
    maxAge: 10 * 60,
  });
  return res;
}
