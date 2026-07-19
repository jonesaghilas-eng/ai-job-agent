import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { encryptSecret } from '@/lib/crypto';
import {
  oauthStateCookieMatches,
  safeLocalPath,
  verifyGmailOAuthState,
} from '@/lib/oauth-state';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function callbackUrl(req: Request): string {
  return process.env.GOOGLE_REDIRECT_URI ?? new URL('/api/gmail/callback', req.url).href;
}

async function tokenInfo(accessToken: string): Promise<{ email?: string; scope?: string }> {
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`);
  if (!res.ok) return {};
  return (await res.json()) as { email?: string; scope?: string };
}

function hasRequiredScopes(scope: string | undefined): boolean {
  const scopes = new Set((scope ?? '').split(/\s+/).filter(Boolean));
  return scopes.has('https://www.googleapis.com/auth/gmail.send') &&
    (scopes.has('https://www.googleapis.com/auth/gmail.readonly') || scopes.has('https://mail.google.com/'));
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const error = url.searchParams.get('error');
  const cookieStore = await cookies();
  const expectedState = cookieStore.get('gmail_oauth_state')?.value;
  const verifiedState = verifyGmailOAuthState(state);
  const next = safeLocalPath(verifiedState?.next);

  const redirect = (reason: string) => {
    const target = new URL(next, url.origin);
    target.searchParams.set('gmail', reason);
    const res = NextResponse.redirect(target);
    res.cookies.delete('gmail_oauth_state');
    res.cookies.delete('gmail_oauth_next');
    return res;
  };

  if (!state || !expectedState || !verifiedState || !oauthStateCookieMatches(state, expectedState)) {
    return redirect('state_mismatch');
  }

  const user = await getCurrentUser();
  if (user.id !== verifiedState.sub) return redirect('state_subject_mismatch');
  if (error) return redirect(`oauth_${error}`);
  if (!code) return redirect('missing_code');

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return redirect('missing_google_client');

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: callbackUrl(req),
      grant_type: 'authorization_code',
    }),
  });

  if (!tokenRes.ok) {
    // Provider bodies can echo request details. Keep OAuth codes/tokens out of
    // desktop logs and retain only the status needed for diagnostics.
    logger.error('gmail/callback token exchange failed with status:', { status: tokenRes.status });
    return redirect('token_exchange_failed');
  }

  const token = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    scope?: string;
  };
  if (!token.access_token) return redirect('missing_access_token');

  const info = await tokenInfo(token.access_token);
  const scope = info.scope ?? token.scope;
  if (!hasRequiredScopes(scope)) {
    logger.error('gmail/callback missing scopes:', { scope });
    return redirect('missing_required_scope');
  }
  if (!token.refresh_token) {
    logger.error('gmail/callback missing refresh token despite prompt=consent');
    return redirect('missing_refresh_token');
  }

  await prisma.user.update({
    where: { id: user.id },
    data: {
      gmail_refresh_token: encryptSecret(token.refresh_token),
      gmail_email: info.email ?? user.email,
    },
  });

  return redirect('connected');
}
