import type { AutonomyPolicy } from '../autonomy/policy';
import { effectiveEngineOrder } from '../autonomy/policy';

/**
 * Central interface for all browser automation engines (Playwright, Stagehand, Skyvern).
 *
 * The worker never invokes an engine directly; it prepares an EngineContext, asks
 * the adapter for a PrepareResult, and only executes after the central broker has
 * issued a FINAL_SUBMIT SideEffectGrant. This keeps the choice of engine, budget,
 * deadline and cancellation under host control.
 */

export interface EngineContext {
  jobKey: string;
  applyTaskId: string;
  userId: string;
  applyUrl: string;
  provider: string;
  policy: AutonomyPolicy;
  grant: { token: string; grantId: string; expiresAt: Date } | null;
  // Opaque handles; concrete adapters cast to their own types.
  page: unknown;
  browser: unknown;
}

export interface PrepareResult {
  engineName: 'playwright' | 'stagehand' | 'skyvern';
  canProceed: boolean;
  reason?: string;
  budgetUsd: number;
  deadlineAt: Date;
}

export interface ExecuteResult {
  submitted: boolean;
  status: 'SUBMITTED_VERIFIED' | 'SUBMIT_UNVERIFIED' | 'BLOCKED_HUMAN' | 'FAILED';
  reason?: string;
  evidence?: {
    source: 'HOST_NETWORK' | 'HOST_DOM' | 'MODEL' | 'UNKNOWN';
    type: string;
    hash: string;
    correlationKey: string;
  };
}

export interface EngineAdapter {
  readonly name: 'playwright' | 'stagehand' | 'skyvern';
  prepare(context: EngineContext): Promise<PrepareResult>;
  execute(context: EngineContext): Promise<ExecuteResult>;
}

export class EngineNotAvailableError extends Error {
  constructor(public readonly engine: string, public readonly cause?: string) {
    super(`Engine not available: ${engine} — ${cause ?? 'no reason given'}`);
    this.name = 'EngineNotAvailableError';
  }
}

export class EnginePolicyError extends Error {
  constructor(public readonly reason: string) {
    super(`Engine policy rejected: ${reason}`);
    this.name = 'EnginePolicyError';
  }
}

export type EngineName = 'playwright' | 'stagehand' | 'skyvern';

/**
 * Pick the first engine allowed by the user's autonomy policy and the source.
 * Returns `null` when no engine is permitted.
 */
export function selectEngine(
  policy: AutonomyPolicy,
  source: string,
  isAvailable: (engine: EngineName) => boolean,
): EngineName | null {
  const engines = effectiveEngineOrder(policy);
  for (const engine of engines) {
    if (isAvailable(engine)) return engine;
  }
  return null;
}

/**
 * Convenience wrapper that turns a selected engine name into a context deadline.
 */
export function prepareEngineDeadline(now = new Date(), ttlMs = 120_000): Date {
  return new Date(now.getTime() + ttlMs);
}
