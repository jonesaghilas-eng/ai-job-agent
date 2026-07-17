import type { User } from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';
import { prisma } from './db';
import { parsePreferences } from './preferences';
import { macKeychainAvailable, readKeychainSecret, writeKeychainSecret } from './keychain';
import { AUTONOMY_POLICY_VERSION } from './autonomy/policy';

type ApplyAccountCredentials = {
  email: string | null;
  password: string | null;
  generatedPassword: boolean;
  autoCreate: boolean;
};

const CREDENTIALS_CACHE_TTL_MS = 5 * 60 * 1000;
const credentialsCache = new Map<string, { result: ApplyAccountCredentials; expiresAt: number; key: string }>();

function credentialsCacheKey(user: Pick<User, 'id' | 'email' | 'gmail_email' | 'preferences_json'>): string {
  const base = `${user.id}:${user.email}:${user.gmail_email}:${user.preferences_json}`;
  return `${user.id}:${createHash('sha256').update(base).digest('hex')}`;
}

export const APPLY_ACCOUNT_PASSWORD_PROVIDER = 'apply_account_password';
export const PORTAL_KEYCHAIN_SERVICE = 'com.nexus.desktop.portal';
export const APPLY_ACCOUNT_KEYCHAIN_SERVICE = 'com.nexus.desktop.apply-account';
// Must match the effective autonomy policy version so every policy release
// forces a fresh, explicit account-creation opt-in.
export const PORTAL_ACCOUNT_CONSENT_VERSION = AUTONOMY_POLICY_VERSION;

export function applyAccountKeychainAccount(userId: string, email: string): string {
  return `${userId}:${email.trim().toLowerCase()}`;
}

export async function getApplyAccountPassword(userId: string, email: string): Promise<string | null> {
  return readKeychainSecret(APPLY_ACCOUNT_KEYCHAIN_SERVICE, applyAccountKeychainAccount(userId, email));
}

function generatedPassword(): string {
  return `Nexus-${randomBytes(12).toString('base64url')}-26!`;
}

function portalDomain(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return 'generic-portal';
  }
}

const VERIFIED_ATS_SUFFIXES = [
  'greenhouse.io', 'lever.co', 'teamtailor.com', 'myworkdayjobs.com',
  'workday.com', 'smartrecruiters.com', 'successfactors.com', 'oraclecloud.com',
  'jobylon.com', 'varbi.com', 'reachmee.com', 'talentech.io',
];

function verifiedPortalDomain(applyUrl: string, domain: string): boolean {
  try {
    const parsed = new URL(applyUrl);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase().replace(/^www\./, '') !== domain) return false;
    return VERIFIED_ATS_SUFFIXES.some((suffix) => domain === suffix || domain.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

export async function ensurePortalAccountCredentials(
  user: Pick<User, 'id' | 'email' | 'gmail_email' | 'preferences_json'>,
  applyUrl: string,
): Promise<ApplyAccountCredentials & { domain: string; keychainBacked: boolean }> {
  const current = parsePreferences(user.preferences_json);
  const email = current.apply_account_email || user.gmail_email || user.email || null;
  const domain = portalDomain(applyUrl);
  if (!email || !macKeychainAvailable()) {
    return { email, password: null, generatedPassword: false, autoCreate: false, domain, keychainBacked: false };
  }

  const account = `${user.id}:${domain}:${email.toLowerCase()}`;
  const existing = await prisma.portalCredential.findUnique({
    where: {
      user_id_domain_account_email: {
        user_id: user.id,
        domain,
        account_email: email,
      },
    },
  });
  const service = existing?.keychain_service || PORTAL_KEYCHAIN_SERVICE;
  const keychainAccount = existing?.keychain_account || account;
  let password = await readKeychainSecret(service, keychainAccount);
  let generated = false;
  const accountCreationAllowed = current.apply_account_auto_create
    && current.portal_account_consent_version === PORTAL_ACCOUNT_CONSENT_VERSION
    && verifiedPortalDomain(applyUrl, domain);
  if (!password && accountCreationAllowed) {
    password = generatedPassword();
    generated = true;
    await writeKeychainSecret(service, keychainAccount, password);
  }
  await prisma.portalCredential.upsert({
    where: {
      user_id_domain_account_email: {
        user_id: user.id,
        domain,
        account_email: email,
      },
    },
    create: {
      user_id: user.id,
      domain,
      account_email: email,
      keychain_service: service,
      keychain_account: keychainAccount,
      status: password ? 'READY' : 'CONSENT_REQUIRED',
    },
    update: {
      keychain_service: service,
      keychain_account: keychainAccount,
      status: password ? 'READY' : 'CONSENT_REQUIRED',
    },
  });
  return {
    email,
    password,
    generatedPassword: generated,
    autoCreate: Boolean(password && accountCreationAllowed),
    domain,
    keychainBacked: true,
  };
}

export async function ensureApplyAccountCredentials(user: Pick<User, 'id' | 'email' | 'gmail_email' | 'preferences_json'>): Promise<ApplyAccountCredentials> {
  const cacheKey = credentialsCacheKey(user);
  const now = Date.now();
  const cached = credentialsCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.result;

  const current = parsePreferences(user.preferences_json);
  const email = current.apply_account_email || user.gmail_email || user.email || null;
  // Generic credentials are intentionally not generated or read from the
  // database. A portal-specific Keychain reference is resolved only after the
  // verified application origin is known.
  const result: ApplyAccountCredentials = { email, password: null, generatedPassword: false, autoCreate: false };
  credentialsCache.set(cacheKey, { result, expiresAt: now + CREDENTIALS_CACHE_TTL_MS, key: cacheKey });
  return result;
}
