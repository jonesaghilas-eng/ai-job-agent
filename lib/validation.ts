import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { runtimeConfig } from './runtime-config';

/**
 * Central interfaces for the locked beta validation session.
 *
 * These types are the single source of truth for how a ValidationReceipt
 * describes a complete beta gate run, independent of the UI or worker.
 */

export interface BudgetEnvelope {
  installationHeadroomUsd: number;
  profileHeadroomUsd: number;
  missionHeadroomUsd: number;
  visionHeadroomUsd: number;
}

export interface ModelCallAttempt {
  taskClass: string;
  attemptId: string;
  projectedUsd: number;
  actualUsd: number | null;
  generationId: string | null;
  terminalStatus: 'NOT_DISPATCHED' | 'DISPATCHED' | 'SETTLED' | 'OUTCOME_UNKNOWN' | 'BLOCKED';
}

export interface OpenRouterTaskPolicy {
  exactModel: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxPricePrompt: number;
  maxPriceCompletion: number;
  allowFallbacks: false;
  dataCollection: 'deny';
  zdr: true;
}

export interface ValidationSession {
  sessionId: string;
  allowedGates: string[];
  deadlineAt: Date;
  isolatedStateDir: string;
  isolatedPort: number;
  syntheticProfileIds: string[];
  maxSideEffects: number;
}

export interface ValidationReceipt {
  releaseId: string;
  schemaVersion: string;
  schemaHash: string;
  configHash: string;
  validatedAt: Date;
  allowedModels: string[];
  providerCalls: ModelCallAttempt[];
  actualUsd: number;
  reservedUsd: number;
  brokerDecisions: Array<{ decision: string; reason: string; at: Date }>;
  submitTraffic: Array<{ kind: string; allowed: boolean; evidence: string | null }>;
  evidences: Array<{ type: string; strength: string; factIds: string[] }>;
  operationalAlarms: string[];
}

export interface AutonomyReadiness {
  ready: boolean;
  capabilities: {
    fetchReady: boolean;
    applyPrepareReady: boolean;
    emailReady: boolean;
    autonomyReady: boolean;
  };
  profileProgress: number;
  blockers: string[];
  globalPaused: boolean;
  policyVersion: string;
  mode: string;
  enabled: boolean;
  paused: boolean;
  consents: Record<string, string>;
  maxDailySubmits: number;
  budgets: {
    dailyUsd: number;
    runUsd: number;
    visionUsd: number;
  };
  validationReceipt: ValidationReceipt | null;
}

export function buildValidationReceipt(partial: Partial<ValidationReceipt> = {}): ValidationReceipt {
  const cfg = runtimeConfig();
  const base: ValidationReceipt = {
    releaseId: cfg.releaseId,
    schemaVersion: cfg.schemaVersion,
    schemaHash: cfg.schemaHash,
    configHash: cfg.configHash,
    validatedAt: new Date(),
    allowedModels: [cfg.models.normal, cfg.models.vision],
    providerCalls: [],
    actualUsd: 0,
    reservedUsd: 0,
    brokerDecisions: [],
    submitTraffic: [],
    evidences: [],
    operationalAlarms: [],
  };
  return { ...base, ...partial };
}

export function createValidationSession(allowedGates: string[], durationMinutes = 60): ValidationSession {
  return {
    sessionId: randomUUID(),
    allowedGates,
    deadlineAt: new Date(Date.now() + durationMinutes * 60_000),
    isolatedStateDir: '',
    isolatedPort: 0,
    syntheticProfileIds: [],
    maxSideEffects: 0,
  };
}

export function computeReceiptHash(receipt: ValidationReceipt): string {
  const stable = {
    releaseId: receipt.releaseId,
    schemaHash: receipt.schemaHash,
    configHash: receipt.configHash,
    allowedModels: receipt.allowedModels,
    actualUsd: receipt.actualUsd,
    reservedUsd: receipt.reservedUsd,
  };
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}
