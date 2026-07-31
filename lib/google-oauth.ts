/**
 * Google OAuth 2.0 with PKCE for native macOS apps.
 *
 * Follows Google's native OAuth flow:
 * - Authorization Code + PKCE (RFC 7636)
 * - Loopback callback on localhost
 * - state/nonce for CSRF protection
 * - Identity (openid profile email) separate from Gmail (gmail.readonly gmail.send)
 *
 * @see https://developers.google.com/identity/protocols/oauth2/native-app
 * @see https://developers.google.com/identity/openid-connect/openid-connect
 */
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { prisma } from './db';
import { runAsOperator } from './tenant';

// OAuth endpoints
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://accounts.google.com/o/oauth2/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

// Scopes
export const IDENTITY_SCOPES = ['openid', 'profile', 'email'].join(' ');
export const GMAIL_SCOPES = [IDENTITY_SCOPES, 'https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'].join(' ');
export const FULL_SCOPES = GMAIL_SCOPES;

// Single source of truth for the OAuth redirect URI. This exact value must be
// registered under "Authorized redirect URIs" for the OAuth client in Google
// Cloud Console, otherwise Google rejects the flow with redirect_uri_mismatch
// before the user ever reaches the account chooser.
export const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI?.trim()
  || 'http://localhost:3210/api/v1/auth/google/callback';

export interface GoogleClientConfig {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
}

export interface OAuthTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope: string;
  token_type: string;
  id_token?: string;
}

export interface GoogleUserInfo {
  sub: string;
  email: string;
  email_verified: boolean;
  name?: string;
  picture?: string;
  given_name?: string;
  family_name?: string;
  locale?: string;
}

// ── PKCE helpers ─────────────────────────────────────────────────────────

function base64UrlEncode(buffer: Buffer): string {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function sha256(buffer: Buffer): Buffer {
  return createHash('sha256').update(buffer).digest();
}

export function generateCodeVerifier(): string {
  return base64UrlEncode(randomBytes(32));
}

export function generateCodeChallenge(verifier: string): string {
  return base64UrlEncode(sha256(Buffer.from(verifier, 'ascii')));
}

export function generateState(): string {
  return base64UrlEncode(randomBytes(32));
}

export function generateNonce(): string {
  return base64UrlEncode(randomBytes(32));
}

// ── OAuth Transaction ────────────────────────────────────────────────────

const OAUTH_TTL_MS = 10 * 60 * 1000; // 10 minutes

export async function createOAuthTransaction(args: {
  userId?: string;
  scope: string;
  purpose: 'IDENTITY' | 'LINK_IDENTITY' | 'REAUTH' | 'GMAIL' | 'BOTH';
  redirectUri: string;
  codeVerifier: string;
  state: string;
  nonce: string;
}) {
  return runAsOperator(() => prisma.oAuthTransaction.create({
    data: {
      user_id: args.userId ?? null,
      state: args.state,
      code_verifier: args.codeVerifier,
      nonce: args.nonce,
      redirect_uri: args.redirectUri,
      scope: args.scope,
      purpose: args.purpose,
      expires_at: new Date(Date.now() + OAUTH_TTL_MS),
    },
  }));
}

export async function getPendingOAuthTransaction(state: string) {
  const tx = await runAsOperator(() => prisma.oAuthTransaction.findUnique({ where: { state } }));
  if (!tx) return null;
  if (tx.status !== 'PENDING') return null;
  if (new Date() > tx.expires_at) {
    await runAsOperator(() => prisma.oAuthTransaction.update({
      where: { id: tx.id },
      data: { status: 'EXPIRED' },
    }));
    return null;
  }
  return tx;
}

export async function completeOAuthTransaction(id: string, userId: string): Promise<boolean> {
  const result = await runAsOperator(() => prisma.oAuthTransaction.updateMany({
    where: { id, status: 'PENDING', expires_at: { gt: new Date() } },
    data: { user_id: userId, status: 'COMPLETED', completed_at: new Date() },
  }));
  return result.count === 1;
}

// ── Token exchange ───────────────────────────────────────────────────────

export async function exchangeCodeForTokens(
  config: GoogleClientConfig,
  code: string,
  codeVerifier: string,
): Promise<OAuthTokenResponse> {
  const body = new URLSearchParams({
    code,
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    grant_type: 'authorization_code',
    code_verifier: codeVerifier,
  });
  if (config.clientSecret) body.set('client_secret', config.clientSecret);

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Google token exchange failed: ${response.status} ${errorText}`);
  }

  return response.json();
}

export async function refreshAccessToken(
  config: GoogleClientConfig,
  refreshToken: string,
): Promise<OAuthTokenResponse> {
  const body = new URLSearchParams({
    client_id: config.clientId,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  if (config.clientSecret) body.set('client_secret', config.clientSecret);

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Google token refresh failed: ${response.status} ${errorText}`);
  }

  return response.json();
}

export async function revokeToken(accessToken: string): Promise<void> {
  await fetch(GOOGLE_REVOKE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: accessToken }),
  });
}

// ── User info ────────────────────────────────────────────────────────────

export async function getUserInfo(accessToken: string): Promise<GoogleUserInfo> {
  const response = await fetch(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!response.ok) {
    throw new Error(`Google userinfo failed: ${response.status}`);
  }

  return response.json();
}

// ── ID Token validation ──────────────────────────────────────────────────

export function decodeIdTokenPayload(idToken: string): Record<string, unknown> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Invalid ID token format');
  const payload = Buffer.from(parts[1], 'base64url').toString('utf-8');
  return JSON.parse(payload);
}

export interface IdTokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

type GoogleJwk = JsonWebKey & { kid?: string; alg?: string; use?: string };
let jwksCache: { expiresAt: number; keys: GoogleJwk[] } | null = null;

async function googleSigningKeys(): Promise<GoogleJwk[]> {
  if (jwksCache && jwksCache.expiresAt > Date.now()) return jwksCache.keys;
  const response = await fetch(GOOGLE_JWKS_URL, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Google JWKS unavailable (${response.status})`);
  const payload = await response.json() as { keys?: GoogleJwk[] };
  if (!payload.keys?.length) throw new Error('Google JWKS contains no signing keys');
  const cacheControl = response.headers.get('cache-control') ?? '';
  const maxAge = Number(/max-age=(\d+)/i.exec(cacheControl)?.[1] ?? '300');
  jwksCache = {
    keys: payload.keys,
    expiresAt: Date.now() + Math.min(Math.max(maxAge, 60), 3600) * 1000,
  };
  return payload.keys;
}

export async function validateIdToken(
  idToken: string,
  config: GoogleClientConfig,
  expectedNonce?: string,
): Promise<IdTokenClaims> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Invalid ID token format');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as { alg?: string; kid?: string };
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Unsupported ID token signature');
  const jwk = (await googleSigningKeys()).find((candidate) => candidate.kid === header.kid && candidate.kty === 'RSA');
  if (!jwk) throw new Error('Unknown Google signing key');
  const signatureValid = verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey({ key: jwk, format: 'jwk' } as Parameters<typeof createPublicKey>[0]),
    Buffer.from(parts[2], 'base64url'),
  );
  if (!signatureValid) throw new Error('Invalid ID token signature');

  const claims = decodeIdTokenPayload(idToken) as unknown as IdTokenClaims;

  // Validate issuer
  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') {
    throw new Error('Invalid ID token issuer');
  }

  // Validate audience
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(config.clientId)) {
    throw new Error('ID token audience mismatch');
  }

  // Validate expiration
  const now = Math.floor(Date.now() / 1000);
  if (claims.exp <= now) {
    throw new Error('ID token expired');
  }
  if (!Number.isSafeInteger(claims.iat) || claims.iat > now + 60) {
    throw new Error('Invalid ID token issued-at time');
  }

  // Validate nonce if provided
  if (expectedNonce && claims.nonce !== expectedNonce) {
    throw new Error('ID token nonce mismatch');
  }

  return claims;
}

// ── Auth URL builder ─────────────────────────────────────────────────────

export function buildAuthUrl(config: GoogleClientConfig, args: {
  state: string;
  codeChallenge: string;
  nonce: string;
  scope: string;
  // Request a refresh token and force the consent screen. Only needed for
  // Gmail; plain identity sign-in should use the default account chooser.
  offlineAccess?: boolean;
}): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: args.scope,
    state: args.state,
    code_challenge: args.codeChallenge,
    code_challenge_method: 'S256',
    nonce: args.nonce,
  });
  if (args.offlineAccess) {
    params.set('access_type', 'offline');
    params.set('prompt', 'select_account consent');
  } else {
    // Always show the account chooser so a user signed into the wrong Google
    // account in the browser can pick the right one instead of being
    // silently auto-signed-in.
    params.set('prompt', 'select_account');
  }

  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

// ── Redirect URI pre-flight probe ────────────────────────────────────────

// Google rejects an unregistered redirect_uri before rendering any login UI,
// dumping the user on a raw "Error 400: redirect_uri_mismatch" page. Probe the
// authorization endpoint server-side first so the app can show an actionable
// message instead. Fail-open: any network/parse problem means "unknown", and
// the normal flow proceeds.
const MISMATCH_PROBE_OK_TTL_MS = 5 * 60 * 1000;
// A positive mismatch must expire fast: the typical next step is the user
// registering the URI and immediately retrying.
const MISMATCH_PROBE_ERROR_TTL_MS = 30 * 1000;
let mismatchProbeCache: { checkedAt: number; redirectUri: string; clientId: string; mismatch: boolean } | null = null;

export async function detectRedirectUriMismatch(config: GoogleClientConfig): Promise<boolean> {
  const now = Date.now();
  const ttl = mismatchProbeCache?.mismatch ? MISMATCH_PROBE_ERROR_TTL_MS : MISMATCH_PROBE_OK_TTL_MS;
  if (mismatchProbeCache
    && mismatchProbeCache.checkedAt + ttl > now
    && mismatchProbeCache.redirectUri === config.redirectUri
    && mismatchProbeCache.clientId === config.clientId) {
    return mismatchProbeCache.mismatch;
  }
  let mismatch = false;
  try {
    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: 'code',
      scope: 'openid',
    });
    const response = await fetch(`${GOOGLE_AUTH_URL}?${params.toString()}`, {
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    const location = response.headers.get('location') ?? '';
    const authError = /[?&]authError=([^&]+)/.exec(location)?.[1];
    if (location.includes('/signin/oauth/error') && authError) {
      mismatch = Buffer.from(decodeURIComponent(authError), 'base64url')
        .toString('utf-8')
        .includes('redirect_uri_mismatch');
    }
  } catch {
    return false;
  }
  mismatchProbeCache = { checkedAt: now, redirectUri: config.redirectUri, clientId: config.clientId, mismatch };
  return mismatch;
}
