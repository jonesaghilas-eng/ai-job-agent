/**
 * Worker-side budget kill-switch.
 *
 * Polls the app backend for the current run/day spend before each expensive
 * browser apply. If the run is over cap or "tight", the worker reports the
 * job as budget-exhausted and skips it instead of burning quota.
 */
import { api } from './api-client.js';

export const VISION_MODEL = 'qwen/qwen3-vl-8b-instruct';
export const VISION_MAX_USD = 0.005;
export const STAGEHAND_MODEL = 'deepseek/deepseek-v4-flash';
export const STAGEHAND_CALL_MAX_USD = 0.001;

export interface BudgetStatus {
  withinBudget: boolean;
  tight: boolean;
  runUsd: number;
  runCap: number;
  dayUsd: number;
  dayCap: number;
}

export interface DispatchStatus {
  success: true;
  reservationId: string;
  reservationStatus: string | null;
  dispatchStatus: string;
  dispatchedAt: string | null;
  reservedUsd: number;
  actualUsd: number;
  errorCode: string | null;
}

export async function checkBudget(runId: string, userId: string): Promise<BudgetStatus> {
  return api<BudgetStatus>(`/api/worker/budget?runId=${encodeURIComponent(runId)}&userId=${encodeURIComponent(userId)}`);
}

export async function reserveVisionBudget(args: { runId: string; userId: string; maxUsd: number; idempotencyKey: string }): Promise<{ reservationId: string }> {
  if (!Number.isFinite(args.maxUsd) || args.maxUsd <= 0 || args.maxUsd > VISION_MAX_USD) throw new Error('INVALID_VISION_CALL_BUDGET');
  return api<{ success: true; reservationId: string }>('/api/worker/budget', {
    method: 'POST',
    body: JSON.stringify({
      action: 'reserve',
      runId: args.runId,
      userId: args.userId,
      node: 'VISION_SKYVERN',
      model: VISION_MODEL,
      maxUsd: args.maxUsd,
      vision: true,
      idempotencyKey: args.idempotencyKey,
    }),
  });
}

export async function reserveStagehandBudget(args: { runId: string; userId: string; maxUsd: number; idempotencyKey: string }): Promise<{ reservationId: string }> {
  if (!Number.isFinite(args.maxUsd) || args.maxUsd <= 0 || args.maxUsd > STAGEHAND_CALL_MAX_USD) throw new Error('INVALID_STAGEHAND_CALL_BUDGET');
  return api<{ success: true; reservationId: string }>('/api/worker/budget', {
    method: 'POST',
    body: JSON.stringify({
      action: 'reserve',
      runId: args.runId,
      userId: args.userId,
      node: 'STAGEHAND',
      model: STAGEHAND_MODEL,
      maxUsd: args.maxUsd,
      vision: false,
      idempotencyKey: args.idempotencyKey,
    }),
  });
}

export async function reconcileStagehandBudget(args: {
  reservationId: string;
  userId: string;
  actualUsd: number;
  inputTokens?: number;
  outputTokens?: number;
}): Promise<void> {
  await api('/api/worker/budget', {
    method: 'POST',
    body: JSON.stringify({
      action: 'reconcile',
      reservationId: args.reservationId,
      userId: args.userId,
      model: STAGEHAND_MODEL,
      actualUsd: args.actualUsd,
      inputTokens: args.inputTokens ?? 0,
      outputTokens: args.outputTokens ?? 0,
    }),
  });
}

export async function markStagehandBudgetUnknown(
  reservationId: string,
  userId: string,
  errorCode: string,
): Promise<void> {
  await api('/api/worker/budget', {
    method: 'POST',
    body: JSON.stringify({
      action: 'unknown',
      reservationId,
      userId,
      errorCode: errorCode.slice(0, 240),
    }),
  });
}

export async function markVisionBudgetUnknown(
  reservationId: string,
  userId: string,
  errorCode: string,
): Promise<void> {
  await api('/api/worker/budget', {
    method: 'POST',
    body: JSON.stringify({
      action: 'unknown',
      reservationId,
      userId,
      errorCode: errorCode.slice(0, 240),
    }),
  });
}

export async function reconcileVisionBudget(args: {
  reservationId: string;
  userId: string;
  actualUsd: number;
  inputTokens?: number;
  outputTokens?: number;
}): Promise<void> {
  await api('/api/worker/budget', {
    method: 'POST',
    body: JSON.stringify({
      action: 'reconcile',
      reservationId: args.reservationId,
      userId: args.userId,
      model: VISION_MODEL,
      actualUsd: args.actualUsd,
      inputTokens: args.inputTokens ?? 0,
      outputTokens: args.outputTokens ?? 0,
    }),
  });
}

export async function getDispatchStatus(reservationId: string, userId: string): Promise<DispatchStatus> {
  return api<DispatchStatus>(`/api/worker/budget?reservationId=${encodeURIComponent(reservationId)}&userId=${encodeURIComponent(userId)}`);
}

export async function releaseStagehandBudget(reservationId: string, userId: string): Promise<void> {
  await api('/api/worker/budget', {
    method: 'POST',
    body: JSON.stringify({ action: 'release', reservationId, userId }),
  });
}

export async function releaseVisionBudget(reservationId: string, userId: string): Promise<void> {
  await api('/api/worker/budget', {
    method: 'POST',
    body: JSON.stringify({ action: 'release', reservationId, userId }),
  });
}
