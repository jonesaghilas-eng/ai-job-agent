import { prisma } from './db';
import { logger } from './logger';
import { randomUUID } from 'node:crypto';

/**
 * Runtime cost guard.
 *
 * Cost is non-deterministic — tool calls, retries, and looping connectors make a
 * static per-step estimate worthless. So we tally *actual* spend: one `RunCost`
 * row per real model call (`recordCost`), and a live sum checked at each node
 * (`budgetOk`) that trips a kill-switch before a run can quietly run away.
 *
 * Runtime caps are upper bounds. Durable Autopilot runs can choose lower caps,
 * but can never exceed the configured defaults:
 *   NEXUS_RUN_BUDGET_USD    (default 0.15) per assignment
 *   NEXUS_DAILY_BUDGET_USD  (default 0.50) per UTC calendar day
 *   NEXUS_VISION_BUDGET_USD (default 0.03) per assignment
 */

type Price = { in: number; out: number }; // USD per 1M tokens

// List prices (approximate for third parties; verify before relying on them).
const PRICES: { match: RegExp; price: Price }[] = [
  { match: /opus/i, price: { in: 5, out: 25 } },
  { match: /sonnet/i, price: { in: 3, out: 15 } },
  { match: /haiku/i, price: { in: 1, out: 5 } },
  // DeepSeek via direct API or OpenRouter — extremely cheap.
  { match: /deepseek[-_. ]*v4[-_. ]*flash/i, price: { in: 0.09, out: 0.18 } },
  { match: /deepseek[-_. ]*v4[-_. ]*pro/i, price: { in: 0.435, out: 0.87 } },
  { match: /deepseek[-_. ]*r1[-_. ]*distill/i, price: { in: 0.2, out: 0.5 } },
  { match: /deepseek[-_. ]*r1/i, price: { in: 1.5, out: 5 } },
  { match: /deepseek/i, price: { in: 0.28, out: 0.42 } },
  // Qwen via OpenRouter/Alibaba — cheap vision-capable models.
  { match: /qwen[-_. ]*3\.?7[-_. ]*max/i, price: { in: 1.25, out: 3.75 } },
  { match: /qwen[-_. ]*3\.?7[-_. ]*plus/i, price: { in: 0.32, out: 1.28 } },
  { match: /qwen[-_. ]*3\.?6[-_. ]*plus/i, price: { in: 0.325, out: 1.95 } },
  { match: /qwen[-_. ]*3\.?6[-_. ]*35b[-_. ]*a3b/i, price: { in: 0.14, out: 1.0 } },
  { match: /qwen[-_. ]*3\.?5[-_. ]*flash[-_. ]*02[-_. ]*23/i, price: { in: 0.065, out: 0.26 } },
  { match: /qwen[-_. ]*3\.?5[-_. ]*9b/i, price: { in: 0.1, out: 0.15 } },
  { match: /qwen[-_. ]*3\.?5[-_. ]*plus[-_. ]*02[-_. ]*15/i, price: { in: 0.26, out: 1.56 } },
  { match: /qwen/i, price: { in: 0.5, out: 1.5 } },
  // Zhipu GLM
  { match: /glm[-_. ]*5\.?2/i, price: { in: 0.35, out: 1.10 } },
  { match: /glm/i, price: { in: 0.6, out: 1.92 } },
  { match: /gemini[-_. ]*(2\.?5[-_. ]*)?flash/i, price: { in: 0.1, out: 0.4 } },
  { match: /gemini/i, price: { in: 1.25, out: 5 } },
  { match: /grok/i, price: { in: 3, out: 15 } },
  { match: /gpt|o\d|openai/i, price: { in: 2.5, out: 10 } },
];
const DEFAULT_PRICE: Price = { in: 3, out: 15 };

export function priceFor(model: string): Price {
  return PRICES.find((p) => p.match.test(model))?.price ?? DEFAULT_PRICE;
}

/** Tolerant token reader — handles AI SDK v6 (`inputTokens`) and older shapes. */
function tokens(usage: unknown): { input: number; output: number } {
  const u = (usage ?? {}) as Record<string, unknown>;
  const num = (...keys: string[]) => {
    for (const k of keys) {
      const v = u[k];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return 0;
  };
  return {
    input: num('inputTokens', 'promptTokens', 'input_tokens'),
    output: num('outputTokens', 'completionTokens', 'output_tokens'),
  };
}

export function costOf(model: string, usage: unknown): { usd: number; input: number; output: number } {
  const { input, output } = tokens(usage);
  const p = priceFor(model);
  return { usd: (input / 1e6) * p.in + (output / 1e6) * p.out, input, output };
}

// Tolerate malformed env values: fall back to the default rather than NaN
// (a NaN cap would make every comparison false and silently halt every run).
const capFromEnv = (raw: string | undefined, fallback: number): number => {
  const v = Number(raw ?? String(fallback));
  return Number.isFinite(v) ? v : fallback;
};
const runCap = () => capFromEnv(process.env.NEXUS_RUN_BUDGET_USD ?? process.env.NEXUS_RUN_USD_CAP, 0.15);
const dayCap = () => capFromEnv(process.env.NEXUS_DAILY_BUDGET_USD ?? process.env.NEXUS_DAY_USD_CAP, 0.5);
const visionCap = () => capFromEnv(process.env.NEXUS_VISION_BUDGET_USD, 0.03);

type BudgetScope = {
  canonicalRunId: string;
  aliasRunIds: string[];
  runCapUsd: number;
  visionCapUsd: number;
};

function tightestPositiveCap(...caps: Array<number | null | undefined>): number {
  const positive = caps.filter((cap): cap is number => typeof cap === 'number' && Number.isFinite(cap) && cap > 0);
  return positive.length ? Math.min(...positive) : 0;
}

/**
 * AgentRun and ApplyRun are compatibility layers below AutopilotRun. Model
 * calls made from any of those layers must spend against the same assignment,
 * otherwise strategy/draft calls can each appear to have a fresh budget.
 */
async function resolveBudgetScope(userId: string, runId: string): Promise<BudgetScope> {
  let autopilot = await prisma.autopilotRun.findFirst({
    where: { id: runId, user_id: userId },
    select: { id: true, budget_usd: true, vision_budget_usd: true },
  });

  if (!autopilot) {
    const [searchRun, applyRun] = await Promise.all([
      prisma.agentRun.findFirst({
        where: { id: runId, user_id: userId },
        select: { autopilot_run_id: true },
      }),
      prisma.applyRun.findFirst({
        where: { id: runId, user_id: userId },
        select: { autopilot_run_id: true },
      }),
    ]);
    const autopilotRunId = searchRun?.autopilot_run_id ?? applyRun?.autopilot_run_id ?? null;
    if (autopilotRunId) {
      autopilot = await prisma.autopilotRun.findFirst({
        where: { id: autopilotRunId, user_id: userId },
        select: { id: true, budget_usd: true, vision_budget_usd: true },
      });
    }
  }

  if (!autopilot) {
    return {
      canonicalRunId: runId,
      aliasRunIds: [runId],
      runCapUsd: runCap(),
      visionCapUsd: visionCap(),
    };
  }

  const [searchRuns, applyRuns] = await Promise.all([
    prisma.agentRun.findMany({
      where: { user_id: userId, autopilot_run_id: autopilot.id },
      select: { id: true },
    }),
    prisma.applyRun.findMany({
      where: { user_id: userId, autopilot_run_id: autopilot.id },
      select: { id: true },
    }),
  ]);
  return {
    canonicalRunId: autopilot.id,
    aliasRunIds: [...new Set([autopilot.id, runId, ...searchRuns.map((run) => run.id), ...applyRuns.map((run) => run.id)])],
    runCapUsd: tightestPositiveCap(runCap(), autopilot.budget_usd),
    visionCapUsd: tightestPositiveCap(visionCap(), autopilot.vision_budget_usd),
  };
}

export class BudgetExceededError extends Error {
  constructor(public readonly scope: 'run' | 'day' | 'vision', public readonly cap: number) {
    super(`BUDGET_EXCEEDED:${scope}:${cap.toFixed(4)}`);
  }
}

/**
 * Atomically reserve worst-case spend before a provider call. Active
 * reservations count against the same caps as reconciled RunCost rows, so two
 * concurrent calls cannot both observe the same remaining budget.
 */
export async function reserveBudget(args: {
  userId: string;
  runId: string;
  node: string;
  model: string;
  maxUsd: number;
  vision?: boolean;
}) {
  if (!Number.isFinite(args.maxUsd) || args.maxUsd <= 0) {
    throw new Error('INVALID_BUDGET_RESERVATION_AMOUNT');
  }
  const scope = await resolveBudgetScope(args.userId, args.runId);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60_000);
  return prisma.$transaction(async (tx) => {
    await tx.budgetReservation.updateMany({
      where: { user_id: args.userId, status: 'RESERVED', expires_at: { lt: now } },
      data: { status: 'EXPIRED' },
    });
    const dayStart = new Date(now);
    dayStart.setUTCHours(0, 0, 0, 0);
    const [runActual, dayActual, runReserved, dayReserved, visionReserved] = await Promise.all([
      tx.runCost.aggregate({ where: { user_id: args.userId, run_id: { in: scope.aliasRunIds } }, _sum: { usd: true } }),
      tx.runCost.aggregate({ where: { user_id: args.userId, occurred_at: { gte: dayStart } }, _sum: { usd: true } }),
      tx.budgetReservation.aggregate({
        where: { user_id: args.userId, run_id: { in: scope.aliasRunIds }, status: 'RESERVED', expires_at: { gte: now } },
        _sum: { max_usd: true },
      }),
      tx.budgetReservation.aggregate({
        where: { user_id: args.userId, status: 'RESERVED', expires_at: { gte: now }, created_at: { gte: dayStart } },
        _sum: { max_usd: true },
      }),
      tx.budgetReservation.aggregate({
        where: { user_id: args.userId, run_id: { in: scope.aliasRunIds }, status: 'RESERVED', expires_at: { gte: now }, node: { startsWith: 'VISION_' } },
        _sum: { max_usd: true },
      }),
    ]);
    const nextRun = (runActual._sum.usd ?? 0) + (runReserved._sum.max_usd ?? 0) + args.maxUsd;
    const nextDay = (dayActual._sum.usd ?? 0) + (dayReserved._sum.max_usd ?? 0) + args.maxUsd;
    const nextVision = (visionReserved._sum.max_usd ?? 0) + (args.vision ? args.maxUsd : 0);
    if (scope.runCapUsd > 0 && nextRun > scope.runCapUsd) throw new BudgetExceededError('run', scope.runCapUsd);
    if (dayCap() > 0 && nextDay > dayCap()) throw new BudgetExceededError('day', dayCap());
    if (args.vision && scope.visionCapUsd > 0 && nextVision > scope.visionCapUsd) throw new BudgetExceededError('vision', scope.visionCapUsd);
    return tx.budgetReservation.create({
      data: {
        user_id: args.userId,
        run_id: scope.canonicalRunId,
        idempotency_key: randomUUID(),
        node: args.vision ? `VISION_${args.node}` : args.node,
        model: args.model,
        max_usd: args.maxUsd,
        expires_at: expiresAt,
      },
    });
  }, { timeout: 10_000, maxWait: 5_000 });
}

export async function reconcileBudget(reservationId: string, model: string, usage: unknown) {
  const cost = costOf(model, usage);
  return reconcileBudgetAmount(reservationId, {
    model,
    actualUsd: cost.usd,
    inputTokens: cost.input,
    outputTokens: cost.output,
  });
}

/**
 * Reconcile a reservation when the provider reports an explicit cost. Browser
 * agents such as Skyvern can make several internal model calls; their summed
 * provider cost is more accurate than pretending the whole run was one call.
 */
export async function reconcileBudgetAmount(
  reservationId: string,
  args: {
    model: string;
    actualUsd: number;
    inputTokens?: number;
    outputTokens?: number;
  },
) {
  const cost = {
    usd: Math.max(0, Number.isFinite(args.actualUsd) ? args.actualUsd : 0),
    input: Math.max(0, Math.trunc(args.inputTokens ?? 0)),
    output: Math.max(0, Math.trunc(args.outputTokens ?? 0)),
  };
  return prisma.$transaction(async (tx) => {
    const reservation = await tx.budgetReservation.findUnique({ where: { id: reservationId } });
    if (!reservation) throw new Error('BUDGET_RESERVATION_NOT_FOUND');
    if (reservation.status === 'RECONCILED') {
      return {
        usd: reservation.actual_usd ?? 0,
        input: reservation.input_tokens,
        output: reservation.output_tokens,
      };
    }
    if (reservation.status !== 'RESERVED') {
      throw new Error(`BUDGET_RESERVATION_NOT_ACTIVE:${reservation.status}`);
    }
    await tx.runCost.create({
      data: {
        user_id: reservation.user_id,
        run_id: reservation.run_id,
        node: reservation.node,
        model: args.model,
        input_tokens: cost.input,
        output_tokens: cost.output,
        usd: cost.usd,
      },
    });
    await tx.budgetReservation.update({
      where: { id: reservation.id },
      data: {
        status: 'RECONCILED',
        actual_usd: cost.usd,
        input_tokens: cost.input,
        output_tokens: cost.output,
        reconciled_at: new Date(),
      },
    });
    return cost;
  }, { timeout: 10_000, maxWait: 5_000 });
}

export async function releaseBudget(reservationId: string) {
  await prisma.budgetReservation.updateMany({
    where: { id: reservationId, status: 'RESERVED' },
    data: { status: 'RELEASED' },
  });
}

/** Record the real cost of one model call. Best-effort: never breaks the run. */
export async function recordCost(args: {
  runId: string;
  node: string;
  model: string;
  usage: unknown;
}): Promise<{ ok: true; usd: number } | { ok: false; usd: number; error: unknown }> {
  const { usd, input, output } = costOf(args.model, args.usage);
  try {
    await prisma.runCost.create({
      data: {
        run_id: args.runId,
        node: args.node,
        model: args.model,
        input_tokens: input,
        output_tokens: output,
        usd,
      },
    });
  } catch (error) {
    logger.warn({
      event: 'record_cost_failed',
      runId: args.runId,
      node: args.node,
      model: args.model,
      usd,
      error,
    });
    return { ok: false, usd, error };
  }
  return { ok: true, usd };
}

export async function spentOnRun(runId: string, userId?: string): Promise<number> {
  const runIds = userId ? (await resolveBudgetScope(userId, runId)).aliasRunIds : [runId];
  const agg = await prisma.runCost.aggregate({ where: { ...(userId ? { user_id: userId } : {}), run_id: { in: runIds } }, _sum: { usd: true } });
  return agg._sum.usd ?? 0;
}

export async function spentToday(userId?: string): Promise<number> {
  // UTC day boundary so the cap is deterministic regardless of server timezone.
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const agg = await prisma.runCost.aggregate({
    where: { ...(userId ? { user_id: userId } : {}), occurred_at: { gte: start } },
    _sum: { usd: true },
  });
  return agg._sum.usd ?? 0;
}

export interface BudgetStatus {
  runUsd: number;
  runReservedUsd: number;
  dayUsd: number;
  dayReservedUsd: number;
  runCap: number;
  dayCap: number;
  visionCap: number;
  withinBudget: boolean;
}

export async function budgetStatus(runId: string, userId?: string): Promise<BudgetStatus> {
  const now = new Date();
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const scope = userId
    ? await resolveBudgetScope(userId, runId)
    : { canonicalRunId: runId, aliasRunIds: [runId], runCapUsd: runCap(), visionCapUsd: visionCap() };
  const [runUsd, dayUsd, runReserved, dayReserved] = await Promise.all([
    spentOnRun(runId, userId),
    spentToday(userId),
    prisma.budgetReservation.aggregate({
      where: { ...(userId ? { user_id: userId } : {}), run_id: { in: scope.aliasRunIds }, status: 'RESERVED', expires_at: { gte: now } },
      _sum: { max_usd: true },
    }),
    prisma.budgetReservation.aggregate({
      where: { ...(userId ? { user_id: userId } : {}), status: 'RESERVED', expires_at: { gte: now }, created_at: { gte: dayStart } },
      _sum: { max_usd: true },
    }),
  ]);
  const runReservedUsd = runReserved._sum.max_usd ?? 0;
  const dayReservedUsd = dayReserved._sum.max_usd ?? 0;
  const rc = scope.runCapUsd;
  const dc = dayCap();
  const withinBudget = (rc <= 0 || runUsd + runReservedUsd < rc) && (dc <= 0 || dayUsd + dayReservedUsd < dc);
  return { runUsd, runReservedUsd, dayUsd, dayReservedUsd, runCap: rc, dayCap: dc, visionCap: scope.visionCapUsd, withinBudget };
}

/** Kill-switch check: true while there is headroom on both the run and day caps. */
export async function budgetOk(runId: string, userId?: string): Promise<boolean> {
  return (await budgetStatus(runId, userId)).withinBudget;
}

/** Today's spend + the configured caps — for the UI budget panel. */
export async function dayBudget(userId?: string): Promise<{ dayUsd: number; dayCap: number; runCap: number }> {
  return { dayUsd: await spentToday(userId), dayCap: dayCap(), runCap: runCap() };
}
