/**
 * Parse Nexus's local Skyvern ownership record without exposing its nonce or
 * other process-binding material.  Pre-release builds wrote just a PID, while
 * the managed adapter now writes JSON metadata; accepting both makes a safe
 * upgrade visible in the desktop status UI.
 */
export function localSkyvernPid(raw: string): number | null {
  const value = raw.trim();
  if (!value) return null;

  if (/^\d+$/.test(value)) {
    const pid = Number(value);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  }

  try {
    const parsed = JSON.parse(value) as { pid?: unknown };
    const pid = typeof parsed.pid === 'number' ? parsed.pid : Number(parsed.pid);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}
