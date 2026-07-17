import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator } from '@/lib/tenant';
import {
  BudgetExceededError,
  budgetStatus,
  reconcileBudgetAmount,
  releaseBudget,
  reserveBudget,
} from '@/lib/budget';
import { prisma } from '@/lib/db';
import { NEXUS_VISION_MODEL } from '@/lib/runtime-config';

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
  const requestedUserId = new URL(req.url).searchParams.get('userId');
  const userId = await runAsOperator(async () => {
    if (requestedUserId) {
      const exists = await prisma.user.count({ where: { id: requestedUserId } });
      return exists ? requestedUserId : null;
    }
    const applyRun = await prisma.applyRun.findUnique({ where: { id: runId }, select: { user_id: true } });
    return applyRun?.user_id || null;
  });
  if (!userId) return NextResponse.json({ success: false, error: 'BUDGET_TENANT_REQUIRED' }, { status: 400 });
  const status = await runAsOperator(() => budgetStatus(runId, userId));
  const tight =
    !status.withinBudget ||
    (status.runCap > 0 && status.runUsd + status.runReservedUsd > status.runCap * 0.8) ||
    (status.dayCap > 0 && status.dayUsd + status.dayReservedUsd > status.dayCap * 0.8);

  return NextResponse.json({
    success: true,
    runUsd: status.runUsd,
    runReservedUsd: status.runReservedUsd,
    runCap: status.runCap,
    dayUsd: status.dayUsd,
    dayReservedUsd: status.dayReservedUsd,
    dayCap: status.dayCap,
    visionCap: status.visionCap,
    withinBudget: status.withinBudget,
    tight,
  });
}

type BudgetAction =
  | {
      action: 'reserve';
      runId: string;
      userId: string;
      node: string;
      model: string;
      maxUsd: number;
      vision?: boolean;
    }
  | {
      action: 'reconcile';
      reservationId: string;
      userId: string;
      model: string;
      actualUsd: number;
      inputTokens?: number;
      outputTokens?: number;
    }
  | {
      action: 'release';
      reservationId: string;
      userId: string;
    };

async function ownedRun(runId: string, userId: string): Promise<boolean> {
  const [autopilot, apply] = await Promise.all([
    prisma.autopilotRun.count({ where: { id: runId, user_id: userId } }),
    prisma.applyRun.count({ where: { id: runId, user_id: userId } }),
  ]);
  return autopilot + apply > 0;
}

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const body = (await req.json().catch(() => null)) as BudgetAction | null;
  if (!body || typeof body !== 'object' || !('action' in body)) {
    return NextResponse.json({ success: false, error: 'BUDGET_ACTION_REQUIRED' }, { status: 400 });
  }

  try {
    return await runAsOperator(async () => {
      if (body.action === 'reserve') {
        if (
          !body.runId ||
          !body.userId ||
          !body.node ||
          !body.model ||
          !Number.isFinite(body.maxUsd) ||
          body.maxUsd <= 0 ||
          body.maxUsd > 0.005 ||
          body.vision !== true ||
          body.node !== 'VISION_SKYVERN' ||
          body.model !== NEXUS_VISION_MODEL
        ) {
          return NextResponse.json({ success: false, error: 'INVALID_VISION_RESERVATION' }, { status: 400 });
        }
        if (!(await ownedRun(body.runId, body.userId))) {
          return NextResponse.json({ success: false, error: 'BUDGET_RUN_NOT_OWNED' }, { status: 403 });
        }
        const reservation = await reserveBudget({
          userId: body.userId,
          runId: body.runId,
          node: body.node,
          model: body.model,
          maxUsd: body.maxUsd,
          vision: true,
        });
        return NextResponse.json({ success: true, reservationId: reservation.id, expiresAt: reservation.expires_at });
      }

      if (!body.reservationId || !body.userId) {
        return NextResponse.json({ success: false, error: 'BUDGET_RESERVATION_REQUIRED' }, { status: 400 });
      }
      const reservation = await prisma.budgetReservation.findFirst({
        where: { id: body.reservationId, user_id: body.userId },
        select: { id: true, model: true, node: true, max_usd: true, status: true },
      });
      if (!reservation) {
        return NextResponse.json({ success: false, error: 'BUDGET_RESERVATION_NOT_OWNED' }, { status: 403 });
      }

      if (body.action === 'release') {
        await releaseBudget(body.reservationId);
        return NextResponse.json({ success: true });
      }

      if (
        !body.model ||
        body.model !== reservation.model ||
        reservation.model !== NEXUS_VISION_MODEL ||
        reservation.node !== 'VISION_SKYVERN' ||
        !['RESERVED', 'RECONCILED'].includes(reservation.status) ||
        !Number.isFinite(body.actualUsd) ||
        body.actualUsd < 0 ||
        body.actualUsd > reservation.max_usd
      ) {
        return NextResponse.json({ success: false, error: 'INVALID_BUDGET_RECONCILIATION' }, { status: 400 });
      }
      const cost = await reconcileBudgetAmount(body.reservationId, {
        model: body.model,
        actualUsd: body.actualUsd,
        inputTokens: body.inputTokens,
        outputTokens: body.outputTokens,
      });
      return NextResponse.json({ success: true, cost });
    });
  } catch (error) {
    if (error instanceof BudgetExceededError) {
      return NextResponse.json(
        { success: false, error: `BUDGET_EXCEEDED_${error.scope.toUpperCase()}`, cap: error.cap },
        { status: 402 },
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
