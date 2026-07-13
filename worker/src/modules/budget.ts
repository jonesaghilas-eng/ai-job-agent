/**
 * Worker-side budget kill-switch.
 *
 * Polls the app backend for the current run/day spend before each expensive
 * browser apply. If the run is over cap or "tight", the worker reports the
 * job as budget-exhausted and skips it instead of burning quota.
 */
import { api } from './api-client.js';

export interface BudgetStatus {
  withinBudget: boolean;
  tight: boolean;
  runUsd: number;
  runCap: number;
  dayUsd: number;
  dayCap: number;
}

export async function checkBudget(runId: string): Promise<BudgetStatus> {
  return api<BudgetStatus>(`/api/worker/budget?runId=${encodeURIComponent(runId)}`);
}
