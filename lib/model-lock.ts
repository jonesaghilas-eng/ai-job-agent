/**
 * Nexus beta: Model and budget lock configuration
 *
 * Locks OpenRouter to only use:
 * - deepseek/deepseek-v4-flash for text
 * - qwen/qwen3-vl-8b-instruct for vision
 *
 * No auto router, no model lists, no expensive fallbacks.
 * Budget caps per profile with installation-wide hard limits.
 */
export const MODEL_LOCK = {
  /** Only text model allowed */
  TEXT: 'deepseek/deepseek-v4-flash' as const,
  /** Only vision model allowed */
  VISION: 'qwen/qwen3-vl-8b-instruct' as const,
} as const;

/**
 * Budget caps (USD)
 *
 * Per Stockholm day (midnight to midnight Europe/Stockholm):
 * - Installation-wide hard cap: $0.03/day
 * - Per mission cap: $0.01
 * - Vision cap: $0.005
 */
export const BUDGET_CAPS = {
  /** Installation-wide hard daily cap (all profiles combined) */
  INSTALLATION_DAILY_USD: 0.03,
  /** Per mission max */
  MISSION_USD: 0.01,
  /** Vision max per call */
  VISION_USD: 0.005,
} as const;

/**
 * Session duration presets (minutes)
 */
export const SESSION_DURATIONS = [1, 10, 15, 30, 60, 120] as const;
export const SESSION_DURATION_MIN = 1;
export const SESSION_DURATION_MAX = 480;

/**
 * Submission limits
 */
export const DAILY_SUBMIT_LIMIT = 3;

/**
 * Forbidden model patterns — these must NEVER be selected, even as fallback
 */
export const FORBIDDEN_MODEL_PATTERNS = [
  'openrouter/auto',
  'openai/',
  'anthropic/',
  'google/',
  'meta-llama/',
  'mistral/',
] as const;

/**
 * Validate that a model string is allowed.
 * Returns the model if allowed, throws if forbidden.
 */
export function validateModel(model: string): string {
  const normalized = model.toLowerCase();

  for (const pattern of FORBIDDEN_MODEL_PATTERNS) {
    if (normalized.includes(pattern)) {
      throw new Error(`Forbidden model: ${model} matches forbidden pattern "${pattern}"`);
    }
  }

  // Only allow the two pinned models
  if (
    normalized !== MODEL_LOCK.TEXT &&
    normalized !== MODEL_LOCK.VISION
  ) {
    throw new Error(
      `Model "${model}" is not allowed. Only ${MODEL_LOCK.TEXT} and ${MODEL_LOCK.VISION} are permitted.`,
    );
  }

  return model;
}

/**
 * Get the allowed model for a given task type.
 */
export function modelForTask(task: 'text' | 'vision'): string {
  return task === 'vision' ? MODEL_LOCK.VISION : MODEL_LOCK.TEXT;
}

/**
 * Check if a budget exceeds caps.
 * Returns { ok: false, reason: string } if exceeded.
 */
export function checkBudgetExceeded(args: {
  spentToday: number;
  spentOnMission: number;
  requestedUsd: number;
  isVision: boolean;
}): { ok: boolean; reason?: string } {
  if (args.requestedUsd <= 0) {
    return { ok: true };
  }

  // Check installation-wide daily cap
  if (args.spentToday + args.requestedUsd > BUDGET_CAPS.INSTALLATION_DAILY_USD) {
    return {
      ok: false,
      reason: `BUDGET_LIMIT: Daily cap of $${BUDGET_CAPS.INSTALLATION_DAILY_USD.toFixed(2)} would be exceeded (spent: $${args.spentToday.toFixed(4)}, requested: $${args.requestedUsd.toFixed(4)})`,
    };
  }

  // Check per-mission cap
  if (args.spentOnMission + args.requestedUsd > BUDGET_CAPS.MISSION_USD) {
    return {
      ok: false,
      reason: `BUDGET_LIMIT: Mission cap of $${BUDGET_CAPS.MISSION_USD.toFixed(2)} would be exceeded`,
    };
  }

  // Check vision cap
  if (args.isVision && args.requestedUsd > BUDGET_CAPS.VISION_USD) {
    return {
      ok: false,
      reason: `BUDGET_LIMIT: Vision cap of $${BUDGET_CAPS.VISION_USD.toFixed(3)} would be exceeded`,
    };
  }

  return { ok: true };
}

/**
 * Session termination reasons
 */
export type SessionEndReason = 'BUDGET_LIMIT' | 'TIME_LIMIT' | 'SOURCE_EXHAUSTED' | 'USER_STOPPED';

export function sessionEndMessage(reason: SessionEndReason): string {
  switch (reason) {
    case 'BUDGET_LIMIT':
      return 'Sessionen avslutades på grund av budgetgränsen.';
    case 'TIME_LIMIT':
      return 'Sessionen avslutades på grund av tidsgränsen.';
    case 'SOURCE_EXHAUSTED':
      return 'Alla tillgängliga källor har genomsökts.';
    case 'USER_STOPPED':
      return 'Sessionen stoppades av användaren.';
  }
}
