/**
 * Version-bound autonomy policy for the worker.
 *
 * This is the worker-side copy of lib/autonomy/policy.ts. It intentionally
 * does not depend on the app codebase so the worker package can be built
 * independently. The server passes the effective policy and its hash on every
 * claimed QueueItem, and the worker uses these helpers to gate irreversible
 * side effects.
 */

export const AUTONOMY_POLICY_VERSION = 'nexus-autonomy-v1';

export type AutonomyRight =
  | 'submit'
  | 'email_send'
  | 'portal_account_create'
  | 'cv_upload'
  | 'terms_accept';

export interface AutonomyPolicy {
  version: string;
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
  consents: Record<AutonomyRight, string>;
}

export function canPerformRight(policy: AutonomyPolicy | undefined, right: AutonomyRight): boolean {
  if (!policy) return false;
  if (!policy.enabled || policy.paused) return false;
  return policy.consents[right] === AUTONOMY_POLICY_VERSION;
}

export function canSubmit(policy: AutonomyPolicy | undefined, autoSubmit: boolean): boolean {
  return autoSubmit && canPerformRight(policy, 'submit');
}

export function canSendEmail(policy: AutonomyPolicy | undefined, autoApply: boolean): boolean {
  return autoApply && canPerformRight(policy, 'email_send');
}

export function canCreatePortalAccount(policy: AutonomyPolicy | undefined): boolean {
  return canPerformRight(policy, 'portal_account_create');
}

export function canUploadCv(policy: AutonomyPolicy | undefined): boolean {
  return canPerformRight(policy, 'cv_upload');
}

export function canAcceptTerms(policy: AutonomyPolicy | undefined): boolean {
  return canPerformRight(policy, 'terms_accept');
}

export function effectiveEngineOrder(policy: AutonomyPolicy | undefined): AutonomyPolicy['engineOrder'] {
  if (!policy || policy.version !== AUTONOMY_POLICY_VERSION) return ['playwright'];
  return ['playwright', 'stagehand', 'skyvern'];
}

export function isSourceAllowed(policy: AutonomyPolicy | undefined, source: string): boolean {
  if (!policy || policy.version !== AUTONOMY_POLICY_VERSION || !policy.enabled || policy.paused) return false;
  if (policy.sourceBlockList.includes(source)) return false;
  if (policy.sourceAllowList.length === 0) return true;
  return policy.sourceAllowList.includes(source);
}
