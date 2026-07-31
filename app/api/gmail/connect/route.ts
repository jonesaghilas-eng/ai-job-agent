import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { runWithTenant } from '@/lib/tenant';
import {
  buildAuthUrl,
  createOAuthTransaction,
  detectRedirectUriMismatch,
  generateCodeChallenge,
  generateCodeVerifier,
  generateNonce,
  generateState,
  GMAIL_SCOPES,
  GOOGLE_REDIRECT_URI,
} from '@/lib/google-oauth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim() ?? '';
  if (!clientId) return NextResponse.redirect('nexus://app/profile?gmail=missing_google_client');
  const user = await getCurrentUser();
  return runWithTenant(user.id, async () => {
  const redirectUri = GOOGLE_REDIRECT_URI;
  if (await detectRedirectUriMismatch({ clientId, redirectUri })) {
    return NextResponse.redirect(`nexus://app/profile?gmail=redirect_uri_mismatch&uri=${encodeURIComponent(redirectUri)}`);
  }
  const state = generateState();
  const nonce = generateNonce();
  const verifier = generateCodeVerifier();
  await createOAuthTransaction({
    userId: user.id,
    purpose: 'GMAIL',
    scope: GMAIL_SCOPES,
    redirectUri,
    codeVerifier: verifier,
    state,
    nonce,
  });
  const authUrl = buildAuthUrl(
    { clientId, clientSecret: process.env.GOOGLE_CLIENT_SECRET, redirectUri },
    { state, nonce, scope: GMAIL_SCOPES, codeChallenge: generateCodeChallenge(verifier), offlineAccess: true },
  );
  return NextResponse.redirect(authUrl);
  });
}
