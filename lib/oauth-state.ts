import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const STATE_TTL_MS = 10 * 60_000;

export type GmailOAuthState = {
  v: 1;
  purpose: 'gmail_connect';
  sub: string;
  next: string;
  nonce: string;
  exp: number;
};

function sessionSecret(): string {
  const value = process.env.NEXUS_SESSION_SECRET?.trim() ?? '';
  if (value.length < 32) throw new Error('NEXUS_SESSION_SECRET is required for OAuth state');
  return value;
}

export function safeLocalPath(value: string | null | undefined, fallback = '/profile'): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return fallback;
  try {
    const parsed = new URL(value, 'https://nexus.invalid');
    return parsed.origin === 'https://nexus.invalid' ? `${parsed.pathname}${parsed.search}${parsed.hash}` : fallback;
  } catch {
    return fallback;
  }
}

function signature(payload: string): string {
  return createHmac('sha256', sessionSecret()).update(`nexus-oauth-state-v1.${payload}`).digest('base64url');
}

export function signGmailOAuthState(userId: string, next: string): string {
  const state: GmailOAuthState = {
    v: 1,
    purpose: 'gmail_connect',
    sub: userId,
    next: safeLocalPath(next),
    nonce: randomBytes(24).toString('base64url'),
    exp: Date.now() + STATE_TTL_MS,
  };
  const payload = Buffer.from(JSON.stringify(state)).toString('base64url');
  return `${payload}.${signature(payload)}`;
}

export function verifyGmailOAuthState(value: string | null | undefined): GmailOAuthState | null {
  if (!value) return null;
  const [payload, provided, extra] = value.split('.');
  if (!payload || !provided || extra) return null;
  try {
    const expected = signature(payload);
    const providedBytes = Buffer.from(provided);
    const expectedBytes = Buffer.from(expected);
    if (providedBytes.length !== expectedBytes.length || !timingSafeEqual(providedBytes, expectedBytes)) return null;
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<GmailOAuthState>;
    if (
      parsed.v !== 1
      || parsed.purpose !== 'gmail_connect'
      || typeof parsed.sub !== 'string'
      || parsed.sub.length < 1
      || parsed.sub.length > 128
      || typeof parsed.next !== 'string'
      || safeLocalPath(parsed.next, '') !== parsed.next
      || typeof parsed.nonce !== 'string'
      || !/^[A-Za-z0-9_-]{32,64}$/.test(parsed.nonce)
      || !Number.isSafeInteger(parsed.exp)
      || parsed.exp! <= Date.now()
      || parsed.exp! > Date.now() + STATE_TTL_MS + 60_000
    ) return null;
    return parsed as GmailOAuthState;
  } catch {
    return null;
  }
}

export function oauthStateCookieMatches(state: string, cookie: string | undefined): boolean {
  if (!cookie) return false;
  const stateBytes = Buffer.from(state);
  const cookieBytes = Buffer.from(cookie);
  return stateBytes.length === cookieBytes.length && timingSafeEqual(stateBytes, cookieBytes);
}

