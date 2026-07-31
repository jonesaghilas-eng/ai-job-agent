import crypto from 'node:crypto';

/**
 * Version-bound autonomy policy.
 *
 * This is the single source of truth for what the autonomous agent is allowed
 * to do on the user's behalf: which irreversible side effects are consented to,
 * how much may be spent, which models may be used, and which engine order is
 * permitted. A policy version mismatch invalidates any in-flight grants.
 */

export const AUTONOMY_POLICY_VERSION = 'nexus-autonomy-v1';
export type AutonomyMode = 'OFF' | 'REVIEW_EACH' | 'AUTONOMOUS';

export type AutonomyRight =
  | 'submit'
  | 'email_send'
  | 'portal_account_create'
  | 'cv_upload'
  | 'terms_accept';

export interface AutonomyPolicy {
  version: string;
  mode: AutonomyMode;
  enabled: boolean;
  paused: boolean;
  maxDailySubmits: number;
  maxConcurrentBrowsers: number;
  minScoreThreshold: number;
  budgets: {
    dayUsd: number;
    missionUsd: number;
    visionUsd: number;
  };
  models: {
    text: string;
    vision: string;
  };
  engineOrder: ('playwright' | 'stagehand' | 'skyvern')[];
  sourceAllowList: string[];
  sourceBlockList: string[];
  /** Consent versions per irreversible right. Empty = not consented. */
  consents: Record<AutonomyRight, string>;
}

export const DEFAULT_AUTONOMY_POLICY: AutonomyPolicy = {
  version: AUTONOMY_POLICY_VERSION,
  mode: 'REVIEW_EACH',
  enabled: false,
  paused: false,
  maxDailySubmits: 3,
  maxConcurrentBrowsers: 1,
  minScoreThreshold: 85,
  budgets: { dayUsd: 0.03, missionUsd: 0.01, visionUsd: 0.005 },
  models: { text: 'deepseek/deepseek-v4-flash', vision: 'qwen/qwen3-vl-8b-instruct' },
  engineOrder: ['playwright', 'stagehand', 'skyvern'],
  sourceAllowList: [],
  sourceBlockList: [],
  consents: {
    submit: '',
    email_send: '',
    portal_account_create: '',
    cv_upload: '',
    terms_accept: '',
  },
};

/** User-provided override fields stored in `User.preferences_json`. */
export interface AutonomyPolicyInput {
  autonomy_policy_version?: string;
  submit_consent_version?: string;
  email_send_consent_version?: string;
  portal_account_consent_version?: string;
  cv_upload_consent_version?: string;
  terms_consent_version?: string;
  autonomy_enabled?: boolean;
  autonomy_paused?: boolean;
  autonomy_mode?: string;
  max_daily_submits?: number;
  max_concurrent_browsers?: number;
  min_score_threshold?: number;
  budget_day_usd?: number;
  budget_mission_usd?: number;
  budget_vision_usd?: number;
  text_model?: string;
  vision_model?: string;
  engine_order?: string[];
  source_allow_list?: string[];
  source_block_list?: string[];
  auto_submit?: boolean;
  auto_apply?: boolean;
}

const VALID_ENGINES = new Set(['playwright', 'stagehand', 'skyvern']);

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampFloat(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function strArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((s) => s.trim())
    : [];
}

function engineOrder(value: unknown): AutonomyPolicy['engineOrder'] {
  // v1 has one reviewed escalation order. A stored preference must never put a
  // generative engine ahead of deterministic Playwright.
  void value;
  void VALID_ENGINES;
  return [...DEFAULT_AUTONOMY_POLICY.engineOrder];
}

function consentValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Build the effective autonomy policy from stored preference overrides.
 * If the stored policy version does not match `AUTONOMY_POLICY_VERSION`, all
 * consents are reset to empty (CONSENT_REQUIRED) so the user must re-approve.
 */
export function getAutonomyPolicy(input: AutonomyPolicyInput = {}): AutonomyPolicy {
  const mode: AutonomyMode = input.autonomy_mode === 'OFF'
    || input.autonomy_mode === 'REVIEW_EACH'
    || input.autonomy_mode === 'AUTONOMOUS'
    ? input.autonomy_mode
    : DEFAULT_AUTONOMY_POLICY.mode;
  const versionMatch = input.autonomy_policy_version === AUTONOMY_POLICY_VERSION;
  const consents = versionMatch
    ? {
        submit: consentValue(input.submit_consent_version),
        email_send: consentValue(input.email_send_consent_version),
        portal_account_create: consentValue(input.portal_account_consent_version),
        cv_upload: consentValue(input.cv_upload_consent_version),
        terms_accept: consentValue(input.terms_consent_version),
      }
    : { ...DEFAULT_AUTONOMY_POLICY.consents };

  return {
    version: AUTONOMY_POLICY_VERSION,
    mode,
    enabled: mode !== 'OFF'
      && (typeof input.autonomy_enabled === 'boolean' ? input.autonomy_enabled : DEFAULT_AUTONOMY_POLICY.enabled),
    paused: input.autonomy_paused === true,
    maxDailySubmits: clampInt(input.max_daily_submits, 0, DEFAULT_AUTONOMY_POLICY.maxDailySubmits, DEFAULT_AUTONOMY_POLICY.maxDailySubmits),
    maxConcurrentBrowsers: clampInt(input.max_concurrent_browsers, 0, DEFAULT_AUTONOMY_POLICY.maxConcurrentBrowsers, DEFAULT_AUTONOMY_POLICY.maxConcurrentBrowsers),
    minScoreThreshold: clampInt(input.min_score_threshold, 0, 100, DEFAULT_AUTONOMY_POLICY.minScoreThreshold),
    budgets: {
      dayUsd: clampFloat(input.budget_day_usd, 0, DEFAULT_AUTONOMY_POLICY.budgets.dayUsd, DEFAULT_AUTONOMY_POLICY.budgets.dayUsd),
      missionUsd: clampFloat(input.budget_mission_usd, 0, DEFAULT_AUTONOMY_POLICY.budgets.missionUsd, DEFAULT_AUTONOMY_POLICY.budgets.missionUsd),
      visionUsd: clampFloat(input.budget_vision_usd, 0, DEFAULT_AUTONOMY_POLICY.budgets.visionUsd, DEFAULT_AUTONOMY_POLICY.budgets.visionUsd),
    },
    models: { ...DEFAULT_AUTONOMY_POLICY.models },
    engineOrder: engineOrder(input.engine_order),
    sourceAllowList: strArray(input.source_allow_list),
    sourceBlockList: strArray(input.source_block_list),
    consents,
  };
}

export function policyHash(policy: AutonomyPolicy): string {
  const canonical = {
    version: policy.version,
    mode: policy.mode,
    enabled: policy.enabled,
    paused: policy.paused,
    maxDailySubmits: policy.maxDailySubmits,
    maxConcurrentBrowsers: policy.maxConcurrentBrowsers,
    minScoreThreshold: policy.minScoreThreshold,
    budgets: policy.budgets,
    models: policy.models,
    engineOrder: policy.engineOrder,
    sourceAllowList: policy.sourceAllowList,
    sourceBlockList: policy.sourceBlockList,
    consents: Object.fromEntries(
      (Object.keys(policy.consents) as AutonomyRight[]).sort().map((k) => [k, policy.consents[k]]),
    ),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function canPerformRight(policy: AutonomyPolicy, right: AutonomyRight): boolean {
  if (!policy.enabled || policy.paused) return false;
  // FINAL_SUBMIT and EMAIL_SEND are the irreversible boundary-crossing actions;
  // they require the user to be in AUTONOMOUS mode.  Other consented side effects
  // (CV upload, terms accept, portal account create) are part of the prepare/fill
  // chain and may run in REVIEW_EACH, where the final click is still gated by a
  // CONFIRM_SUBMIT waitpoint.
  if ((right === 'submit' || right === 'email_send') && policy.mode !== 'AUTONOMOUS') return false;
  return policy.consents[right] === AUTONOMY_POLICY_VERSION;
}

export function canSubmit(policy: AutonomyPolicy, autoSubmit: boolean): boolean {
  return autoSubmit && canPerformRight(policy, 'submit');
}

export function canSendEmail(policy: AutonomyPolicy, autoApply: boolean): boolean {
  return autoApply && canPerformRight(policy, 'email_send');
}

export function canCreatePortalAccount(policy: AutonomyPolicy): boolean {
  return canPerformRight(policy, 'portal_account_create');
}

export function canUploadCv(policy: AutonomyPolicy): boolean {
  return canPerformRight(policy, 'cv_upload');
}

export function canAcceptTerms(policy: AutonomyPolicy): boolean {
  return canPerformRight(policy, 'terms_accept');
}

export function effectiveEngineOrder(policy: AutonomyPolicy): AutonomyPolicy['engineOrder'] {
  return policy.engineOrder;
}

export function isSourceAllowed(policy: AutonomyPolicy, source: string): boolean {
  if (policy.sourceBlockList.includes(source)) return false;
  if (policy.sourceAllowList.length === 0) return true;
  return policy.sourceAllowList.includes(source);
}
