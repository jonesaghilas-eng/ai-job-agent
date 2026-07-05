import { prisma } from './db';
import { decryptSecret, encryptSecret } from './crypto';

/**
 * A candidate's REAL logged-in session per portal: the cookies she established by
 * logging in herself (in a live browser window). Stored encrypted and reused so
 * the worker applies as her, with natural cookies — no password automation, no
 * bot-detection tricks. One row per user+provider.
 */
export type StoredCookie = {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
};

const PREFIX = 'apply_session:';
export const providerKey = (provider: string) => PREFIX + provider.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

/**
 * Accept cookies pasted from a browser extension (Cookie-Editor / EditThisCookie)
 * — no Browserbase needed. Handles their JSON array shape: name/value/domain plus
 * expirationDate (seconds) and sameSite variants ("no_restriction"/"lax"/…).
 */
export function normalizeImportedCookies(raw: unknown): StoredCookie[] {
  let arr: unknown = raw;
  if (typeof raw === 'string') {
    try { arr = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(arr)) return [];
  const ss = (v: unknown): StoredCookie['sameSite'] => {
    const s = String(v ?? '').toLowerCase();
    if (s === 'strict') return 'Strict';
    if (s === 'lax') return 'Lax';
    if (s === 'no_restriction' || s === 'none') return 'None';
    return undefined;
  };
  const out: StoredCookie[] = [];
  for (const c of arr as Record<string, unknown>[]) {
    if (!c || typeof c !== 'object') continue;
    const name = String(c.name ?? '').trim();
    const domain = String(c.domain ?? '').trim();
    if (!name || !domain) continue;
    const expRaw = c.expirationDate ?? c.expires ?? c.expiry;
    const expires = typeof expRaw === 'number' && expRaw > 0 ? Math.floor(expRaw) : undefined;
    out.push({
      name,
      value: String(c.value ?? ''),
      domain,
      path: typeof c.path === 'string' ? c.path : '/',
      expires,
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      sameSite: ss(c.sameSite),
    });
  }
  return out;
}

/** Persist (or replace) the user's session cookies for a portal. */
export async function saveApplySession(userId: string, provider: string, cookies: StoredCookie[]): Promise<number> {
  const clean = cookies
    .filter((c) => c && c.name && c.domain)
    .map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path ?? '/',
      expires: typeof c.expires === 'number' ? c.expires : undefined,
      httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite,
    }))
    .slice(0, 200);
  if (clean.length === 0) return 0;
  const key = providerKey(provider);
  const ciphertext = encryptSecret(JSON.stringify(clean));
  const existing = await prisma.apiKey.findFirst({ where: { user_id: userId, provider: key } });
  if (existing) {
    await prisma.apiKey.update({ where: { id: existing.id }, data: { ciphertext, is_active: true, masked: `${clean.length} cookies` } });
  } else {
    await prisma.apiKey.create({
      data: { user_id: userId, provider: key, label: `Session ${provider}`, ciphertext, masked: `${clean.length} cookies`, is_active: true },
    });
  }
  return clean.length;
}

/** Load the user's stored cookies for a portal (decrypted), dropping expired ones. */
export async function getApplySession(userId: string, provider: string): Promise<StoredCookie[]> {
  const row = await prisma.apiKey.findFirst({ where: { user_id: userId, provider: providerKey(provider), is_active: true } });
  if (!row) return [];
  try {
    const parsed = JSON.parse(decryptSecret(row.ciphertext)) as StoredCookie[];
    const now = Date.now() / 1000;
    return Array.isArray(parsed) ? parsed.filter((c) => !c.expires || c.expires > now) : [];
  } catch {
    return [];
  }
}

/**
 * ALL of a user's stored cookies across every portal, merged. The worker injects
 * these before applying; addCookies is domain-scoped, so only cookies matching the
 * job's site take effect. Decouples matching from provider labels (robust: a
 * session saved as "Workday" still applies on wd502.myworkdaysite.com).
 */
export async function getAllApplySessionCookies(userId: string): Promise<StoredCookie[]> {
  const rows = await prisma.apiKey.findMany({ where: { user_id: userId, provider: { startsWith: PREFIX }, is_active: true }, select: { ciphertext: true } });
  const now = Date.now() / 1000;
  const out: StoredCookie[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(decryptSecret(row.ciphertext)) as StoredCookie[];
      if (!Array.isArray(parsed)) continue;
      for (const c of parsed) {
        if (!c?.name || !c.domain) continue;
        if (c.expires && c.expires <= now) continue;
        const key = `${c.domain}|${c.path ?? '/'}|${c.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(c);
      }
    } catch { /* skip bad rows */ }
  }
  return out.slice(0, 400);
}

/** Which portals the user has a live session for (for UI state). */
export async function listApplySessions(userId: string): Promise<{ provider: string; count: number }[]> {
  const rows = await prisma.apiKey.findMany({
    where: { user_id: userId, provider: { startsWith: PREFIX }, is_active: true },
    select: { provider: true, masked: true },
  });
  return rows.map((r) => ({ provider: r.provider.slice(PREFIX.length), count: Number((r.masked ?? '').split(' ')[0]) || 0 }));
}
