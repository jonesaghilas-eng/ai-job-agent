/**
 * Transient provider/key health registry.
 *
 * When a provider returns credit/rate-limit/capacity errors we mark it
 * depleted for a cooldown window instead of burning the user's budget on
 * repeated doomed calls. This is in-process memory only; a restart clears it,
 * which is fine because the next real error will re-mark it.
 *
 * Restored from the Devin work log. Note: the original session also rewired
 * lib/ai.ts (runText fallback-model chains) to consult this registry; that
 * rework is not in the current baseline, so this module is standalone until
 * the AI layer is ready to call isProviderHealthy/markProviderError.
 */

type FailureReason = 'credit' | 'rate_limit' | 'capacity' | 'auth' | 'other';

interface HealthRecord {
  reason: FailureReason;
  until: number; // timestamp ms
  message: string;
}

const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes

const health = new Map<string, HealthRecord>();

function classifyError(error: unknown): FailureReason {
  const msg = String(error instanceof Error ? error.message : error).toLowerCase();
  if (/credits?|afford|billing|payment|quota exceeded|insufficient/i.test(msg)) return 'credit';
  if (/rate.?limit|too many requests|429/i.test(msg)) return 'rate_limit';
  if (/unavailable|capacity|high demand|503|overloaded|temporarily/i.test(msg)) return 'capacity';
  if (/auth|forbidden|permission|invalid.?key|401|403/i.test(msg)) return 'auth';
  return 'other';
}

export function providerDepletedKey(provider: string, keyId?: string): string {
  return keyId ? `${provider}:${keyId}` : provider;
}

export function markProviderError(provider: string, error: unknown, keyId?: string, cooldownMs = DEFAULT_COOLDOWN_MS): void {
  const reason = classifyError(error);
  // Only mark credit/rate/auth/capacity as depleted; transient network errors
  // should not blacklist a provider for minutes.
  if (reason === 'other') return;
  const key = providerDepletedKey(provider, keyId);
  health.set(key, {
    reason,
    until: Date.now() + cooldownMs,
    message: error instanceof Error ? error.message : String(error),
  });
}

export function isProviderHealthy(provider: string, keyId?: string): boolean {
  const key = providerDepletedKey(provider, keyId);
  const record = health.get(key);
  if (!record) return true;
  if (Date.now() >= record.until) {
    health.delete(key);
    return true;
  }
  return false;
}

export function providerHealthMessage(provider: string, keyId?: string): string | null {
  const key = providerDepletedKey(provider, keyId);
  const record = health.get(key);
  if (!record) return null;
  if (Date.now() >= record.until) {
    health.delete(key);
    return null;
  }
  return `${provider}${keyId ? ` (${keyId})` : ''} paused (${record.reason}): ${record.message}`;
}

export function clearProviderHealth(): void {
  health.clear();
}
