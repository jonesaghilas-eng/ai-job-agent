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

export interface BudgetStatus {
  withinBudget: boolean;
  tight: boolean;
  runUsd: number;
  runCap: number;
  dayUsd: number;
  dayCap: number;
}

export async function checkBudget(runId: string, userId: string): Promise<BudgetStatus> {
  return api<BudgetStatus>(`/api/worker/budget?runId=${encodeURIComponent(runId)}&userId=${encodeURIComponent(userId)}`);
}

export async function reserveVisionBudget(runId: string, userId: string): Promise<{ reservationId: string }> {
  return api<{ success: true; reservationId: string }>('/api/worker/budget', {
    method: 'POST',
    body: JSON.stringify({
      action: 'reserve',
      runId,
      userId,
      node: 'VISION_SKYVERN',
      model: VISION_MODEL,
      maxUsd: VISION_MAX_USD,
      vision: true,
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

export async function releaseVisionBudget(reservationId: string, userId: string): Promise<void> {
  await api('/api/worker/budget', {
    method: 'POST',
    body: JSON.stringify({ action: 'release', reservationId, userId }),
  });
}
