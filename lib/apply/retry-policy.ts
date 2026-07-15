export const APPLY_PHASE_MAX_ATTEMPTS = 3;
export const APPLY_TOTAL_MAX_ATTEMPTS = 18;
export const APPLY_PHASE_TIMEOUT_MS = 15 * 60 * 1000;

export function normalizeApplyPhase(phase: string | null | undefined): string {
  const normalized = String(phase ?? 'UNKNOWN_PHASE')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
  return normalized || 'UNKNOWN_PHASE';
}

export function nextApplyPhaseAttempt(
  currentPhase: string | null | undefined,
  currentCount: number,
  failedPhase: string | null | undefined,
) {
  const phase = normalizeApplyPhase(failedPhase);
  const count = normalizeApplyPhase(currentPhase) === phase
    ? Math.max(0, currentCount) + 1
    : 1;
  return {
    phase,
    count,
    exhausted: count >= APPLY_PHASE_MAX_ATTEMPTS,
  };
}
