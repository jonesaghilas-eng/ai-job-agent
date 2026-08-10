/**
 * OpenRouter-specific configuration and consent version.
 *
 * Centralized here so route handlers and AI task modules share the same
 * constants, and the Next.js route file never needs to export values that
 * would leak into its public type signature.
 */
import { readKeychainSecret } from './keychain';

export const OPENROUTER_KEYCHAIN_SERVICE = 'com.nexus.desktop.secret';
export const LEGACY_OPENROUTER_KEYCHAIN_ACCOUNT = 'OPENROUTER_API_KEY';
export const LEGACY_OPENROUTER_KEYCHAIN_REF = 'KEYCHAIN_REF:OPENROUTER_API_KEY';
export const OPENROUTER_CONSENT_VERSION = 'openrouter-redacted-v1';

export function openRouterKeychainAccount(userId: string): string {
  return `OPENROUTER_API_KEY:${userId}`;
}

export function openRouterKeychainRef(userId: string): string {
  return `KEYCHAIN_REF:OPENROUTER_API_KEY:${userId}`;
}

export async function getTenantOpenRouterKeyRef(userId: string): Promise<string | null> {
  // Tests and isolated runs can bypass the Keychain with a single-tenant key.
  if (process.env.NEXUS_TEST_OPENROUTER_API_KEY) {
    return process.env.NEXUS_TEST_OPENROUTER_API_KEY;
  }
  const ref = await readKeychainSecret(OPENROUTER_KEYCHAIN_SERVICE, openRouterKeychainAccount(userId));
  if (ref) return ref;
  // Local/dev mode may use the legacy non-tenant env key.
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  return null;
}

export interface OpenRouterKeyStatus {
  label: string;
  limit: number | null;
  limitRemaining: number | null;
  limitReset: string | null;
  usage: number;
  usageDaily: number;
  isFreeTier: boolean;
  disabled: boolean;
}

/**
 * Check OpenRouter key status and remaining budget.
 * Never logs the raw key or the account name.
 */
export async function getOpenRouterKeyStatus(apiKey: string): Promise<OpenRouterKeyStatus | null> {
  try {
    const response = await fetch('https://openrouter.ai/api/v1/key', {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: Record<string, unknown> };
    const d = body.data ?? {};
    return {
      label: typeof d.label === 'string' ? d.label : '',
      limit: typeof d.limit === 'number' ? d.limit : null,
      limitRemaining: typeof d.limit_remaining === 'number' ? d.limit_remaining : null,
      limitReset: typeof d.limit_reset === 'string' ? d.limit_reset : null,
      usage: typeof d.usage === 'number' ? d.usage : 0,
      usageDaily: typeof d.usage_daily === 'number' ? d.usage_daily : 0,
      isFreeTier: d.is_free_tier === true,
      disabled: d.disabled === true,
    };
  } catch {
    return null;
  }
}
