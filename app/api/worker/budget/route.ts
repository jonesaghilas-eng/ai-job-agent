import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator } from '@/lib/tenant';
import { budgetStatus } from '@/lib/budget';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Worker-facing budget check. Returns the current run/day spend plus a flag
 * that tells the worker whether it should avoid expensive operations (browser
 * applies, auto-triggers) because the budget is tight.
 *
 * Restored from the Devin work log; "tight" is computed inline (>80% of either
 * cap) since the current lib/budget baseline doesn't export budgetTight.
 */
export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const runId = new URL(req.url).searchParams.get('runId') ?? 'worker';
  // Spend aggregates span all tenants; the worker acts as operator here.
  const status = await runAsOperator(() => budgetStatus(runId));
  const tight =
    !status.withinBudget ||
    (status.runCap > 0 && status.runUsd > status.runCap * 0.8) ||
    (status.dayCap > 0 && status.dayUsd > status.dayCap * 0.8);

  return NextResponse.json({
    success: true,
    runUsd: status.runUsd,
    runCap: status.runCap,
    dayUsd: status.dayUsd,
    dayCap: status.dayCap,
    withinBudget: status.withinBudget,
    tight,
  });
}
