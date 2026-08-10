import { prisma } from './db';
import { Prisma } from '@prisma/client';
import { logger } from './logger';
import { randomUUID } from 'node:crypto';
import { getAutonomyPolicy } from './autonomy/policy';
import { parsePreferences } from './preferences';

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
 *   NEXUS_RUN_BUDGET_USD    (hard maximum 0.01) per assignment
 *   NEXUS_DAILY_BUDGET_USD  (hard maximum 0.03) per Stockholm day
 *   NEXUS_VISION_BUDGET_USD (hard maximum 0.005) per assignment
 *
 * A cap of zero means disabled. It never means unlimited.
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
  { match: /qwen[-_. ]*3[-_. ]*vl[-_. ]*8b[-_. ]*instruct/i, price: { in: 0.117, out: 0.455 } },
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

/**
 * Version-bound OpenRouter max_price envelope for the pinned models.
 * Used as a fail-closed routing cap: if no provider is priced at or below
 * these per-million-token values, the call is rejected before it spends.
 */
export function maxPriceFor(model: string): { prompt: number; completion: number } {
  const p = priceFor(model);
  return { prompt: p.in, completion: p.out };
}

/**
 * Conservative, model-specific reservation for one provider call. Reserving
 * the whole mission budget for every call makes even cheap batch scoring
 * impossible; reserving from the bounded prompt/output size preserves the
 * atomic guard without inventing budget headroom.
 */
export function estimateModelCallUsd(args: {
  model: string;
  inputChars: number;
  maxOutputTokens: number;
}): number {
  const price = priceFor(args.model);
  const inputTokens = Math.ceil(Math.max(0, args.inputChars) / 3);
  const outputTokens = Math.max(1, Math.trunc(args.maxOutputTokens));
  const estimated = ((inputTokens * price.in) + (outputTokens * price.out)) / 1_000_000;
  return Math.max(0.000_001, Math.ceil(estimated * 1.25 * 1_000_000) / 1_000_000);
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
export const PRODUCT_DAILY_BUDGET_USD = 0.03;
export const PRODUCT_MISSION_BUDGET_USD = 0.01;
export const PRODUCT_VISION_BUDGET_USD = 0.005;

const capFromEnv = (raw: string | undefined, hardMaximum: number): number => {
  const v = Number(raw ?? String(hardMaximum));
  return Number.isFinite(v)
    ? Math.min(hardMaximum, Math.max(0, v))
    : hardMaximum;
};
const runCap = () => capFromEnv(process.env.NEXUS_RUN_BUDGET_USD ?? process.env.NEXUS_RUN_USD_CAP, PRODUCT_MISSION_BUDGET_USD);
const dayCap = () => capFromEnv(process.env.NEXUS_DAILY_BUDGET_USD ?? process.env.NEXUS_DAY_USD_CAP, PRODUCT_DAILY_BUDGET_USD);
const visionCap = () => capFromEnv(process.env.NEXUS_VISION_BUDGET_USD, PRODUCT_VISION_BUDGET_USD);

type BudgetScope = {
  canonicalRunId: string;
  aliasRunIds: string[];
  runCapUsd: number;
  visionCapUsd: number;
};

function tightestCap(...caps: Array<number | null | undefined>): number {
  const configured = caps.filter((cap): cap is number => typeof cap === 'number' && Number.isFinite(cap) && cap >= 0);
  if (configured.some((cap) => cap === 0)) return 0;
  return configured.length ? Math.min(...configured) : 0;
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
    runCapUsd: tightestCap(runCap(), autopilot.budget_usd),
    visionCapUsd: tightestCap(visionCap(), autopilot.vision_budget_usd),
  };
}

const STOCKHOLM_TIME_ZONE = 'Europe/Stockholm';

function stockholmDayKey(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: STOCKHOLM_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const representedUtc = Date.UTC(
    value('year'),
    value('month') - 1,
    value('day'),
    value('hour'),
    value('minute'),
    value('second'),
  );
  return representedUtc - Math.trunc(date.getTime() / 1000) * 1000;
}

function stockholmMidnight(dayKey: string): Date {
  const [year, month, day] = dayKey.split('-').map(Number);
  const nominalUtc = Date.UTC(year, month - 1, day);
  let instant = new Date(nominalUtc);
  instant = new Date(nominalUtc - timeZoneOffsetMs(instant, STOCKHOLM_TIME_ZONE));
  return new Date(nominalUtc - timeZoneOffsetMs(instant, STOCKHOLM_TIME_ZONE));
}

export function stockholmBudgetWindow(now = new Date()): { dayKey: string; start: Date; end: Date } {
  const dayKey = stockholmDayKey(now);
  const [year, month, day] = dayKey.split('-').map(Number);
  const nextNominal = new Date(Date.UTC(year, month - 1, day + 1));
  const nextKey = `${nextNominal.getUTCFullYear()}-${String(nextNominal.getUTCMonth() + 1).padStart(2, '0')}-${String(nextNominal.getUTCDate()).padStart(2, '0')}`;
  return { dayKey, start: stockholmMidnight(dayKey), end: stockholmMidnight(nextKey) };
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
  /** Stable provider-call identity. Replays must reuse the original reservation. */
  idempotencyKey?: string;
}) {
  if (!Number.isFinite(args.maxUsd) || args.maxUsd <= 0) {
    throw new Error('INVALID_BUDGET_RESERVATION_AMOUNT');
  }
  const scope = await resolveBudgetScope(args.userId, args.runId);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60_000);
  if (scope.runCapUsd <= 0) throw new BudgetExceededError('run', scope.runCapUsd);
  if (dayCap() <= 0) throw new BudgetExceededError('day', dayCap());
  if (args.vision && scope.visionCapUsd <= 0) throw new BudgetExceededError('vision', scope.visionCapUsd);
  return prisma.$transaction(async (tx) => {
    const idempotencyKey = args.idempotencyKey?.trim() || randomUUID();
    const existing = args.idempotencyKey
      ? await tx.budgetReservation.findUnique({ where: { idempotency_key: idempotencyKey } })
      : null;
    if (existing) {
      if (existing.user_id !== args.userId || existing.run_id !== scope.canonicalRunId || existing.model !== args.model || existing.max_usd !== args.maxUsd) {
        throw new Error('BUDGET_RESERVATION_IDEMPOTENCY_CONFLICT');
      }
      return existing;
    }
    const protectedReservations = await tx.externalAgentRun.findMany({
      where: {
        user_id: args.userId,
        budget_reservation_id: { not: null },
        status: {
          in: [
            'PENDING',
            'STARTING',
            'RUNNING',
            'CREATE_UNCERTAIN',
            'UNKNOWN_EXTERNAL_STATE',
          ],
        },
      },
      select: { budget_reservation_id: true },
    });
    const protectedIds = protectedReservations
      .map((run) => run.budget_reservation_id)
      .filter((id): id is string => Boolean(id));
    await tx.budgetReservation.updateMany({
      where: {
        user_id: args.userId,
        status: 'RESERVED',
        expires_at: { lt: now },
        ...(protectedIds.length > 0 ? { id: { notIn: protectedIds } } : {}),
      },
      data: { status: 'EXPIRED' },
    });
    const { start: dayStart, end: dayEnd } = stockholmBudgetWindow(now);
    const [user, runActual, installationDayActual, userDayActual, runReserved, installationReserved, userReserved, visionActual, visionReserved] = await Promise.all([
      tx.user.findUnique({ where: { id: args.userId }, select: { preferences_json: true } }),
      tx.runCost.aggregate({ where: { user_id: args.userId, run_id: { in: scope.aliasRunIds } }, _sum: { usd: true } }),
      // The product cap is an installation-wide safety ceiling, not a per-profile allowance.
      tx.runCost.aggregate({ where: { occurred_at: { gte: dayStart, lt: dayEnd } }, _sum: { usd: true } }),
      tx.runCost.aggregate({ where: { user_id: args.userId, occurred_at: { gte: dayStart, lt: dayEnd } }, _sum: { usd: true } }),
      tx.budgetReservation.aggregate({
        where: { user_id: args.userId, run_id: { in: scope.aliasRunIds }, status: 'RESERVED', expires_at: { gte: now } },
        _sum: { max_usd: true },
      }),
      tx.budgetReservation.aggregate({
        // A call made before midnight can still be in flight. Count every live
        // reservation rather than reopening headroom at a date boundary.
        where: { status: 'RESERVED', expires_at: { gte: now } },
        _sum: { max_usd: true },
      }),
      tx.budgetReservation.aggregate({
        where: { user_id: args.userId, status: 'RESERVED', expires_at: { gte: now } },
        _sum: { max_usd: true },
      }),
      // A reconciled Skyvern call remains part of this mission's vision
      // allowance. Counting only live reservations would let a sequence of
      // individually cheap vision calls bypass the $0.005 cumulative cap.
      tx.runCost.aggregate({
        where: {
          user_id: args.userId,
          run_id: { in: scope.aliasRunIds },
          node: { startsWith: 'VISION_' },
        },
        _sum: { usd: true },
      }),
      tx.budgetReservation.aggregate({
        where: { user_id: args.userId, run_id: { in: scope.aliasRunIds }, status: 'RESERVED', expires_at: { gte: now }, node: { startsWith: 'VISION_' } },
        _sum: { max_usd: true },
      }),
    ]);
    if (!user) throw new Error('BUDGET_TENANT_REQUIRED');
    const userDayCap = Math.min(dayCap(), getAutonomyPolicy(parsePreferences(user.preferences_json)).budgets.dayUsd);
    const nextRun = (runActual._sum.usd ?? 0) + (runReserved._sum.max_usd ?? 0) + args.maxUsd;
    const nextInstallationDay = (installationDayActual._sum.usd ?? 0) + (installationReserved._sum.max_usd ?? 0) + args.maxUsd;
    const nextUserDay = (userDayActual._sum.usd ?? 0) + (userReserved._sum.max_usd ?? 0) + args.maxUsd;
    const nextVision = (visionActual._sum.usd ?? 0) + (visionReserved._sum.max_usd ?? 0) + (args.vision ? args.maxUsd : 0);
    if (nextRun > scope.runCapUsd) throw new BudgetExceededError('run', scope.runCapUsd);
    if (nextInstallationDay > dayCap() || nextUserDay > userDayCap) throw new BudgetExceededError('day', userDayCap);
    if (args.vision && nextVision > scope.visionCapUsd) throw new BudgetExceededError('vision', scope.visionCapUsd);
    const reservation = await tx.budgetReservation.create({
      data: {
        user_id: args.userId,
        run_id: scope.canonicalRunId,
        idempotency_key: idempotencyKey,
        node: args.vision && !args.node.startsWith('VISION_') ? `VISION_${args.node}` : args.node,
        model: args.model,
        max_usd: args.maxUsd,
        expires_at: expiresAt,
      },
    });
    await tx.modelCallAttempt.create({
      data: {
        user_id: args.userId,
        run_id: scope.canonicalRunId,
        call_attempt_key: idempotencyKey,
        task_kind: reservation.node,
        model: args.model,
        provider: 'openrouter',
        status: 'NOT_DISPATCHED',
        reservation_id: reservation.id,
        reserved_usd: args.maxUsd,
      },
    });
    return reservation;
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
    if (!['RESERVED', 'OUTCOME_UNKNOWN'].includes(reservation.status)) {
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
    const attempt = await tx.modelCallAttempt.findFirst({
      where: { reservation_id: reservation.id, status: { in: MUTABLE_MODEL_CALL_STATUSES } },
      orderBy: { created_at: 'desc' },
    });
    if (attempt) {
      await tx.modelCallAttempt.updateMany({
        where: { id: attempt.id, status: { in: MUTABLE_MODEL_CALL_STATUSES } },
        data: {
          status: 'SETTLED',
          actual_usd: cost.usd,
          input_tokens: cost.input,
          output_tokens: cost.output,
          reconciled_at: new Date(),
        },
      });
    }
    return cost;
  }, { timeout: 10_000, maxWait: 5_000 });
}

export async function recordModelDispatch(args: { reservationId: string }) {
  return prisma.$transaction(async (tx) => {
    const reservation = await tx.budgetReservation.findUnique({ where: { id: args.reservationId } });
    if (!reservation) throw new Error('BUDGET_RESERVATION_NOT_FOUND');
    if (!['RESERVED', 'OUTCOME_UNKNOWN'].includes(reservation.status)) {
      throw new Error(`BUDGET_RESERVATION_NOT_ACTIVE:${reservation.status}`);
    }
    const existing = await tx.modelCallAttempt.findFirst({
      where: { reservation_id: args.reservationId },
      orderBy: { created_at: 'desc' },
    });
    if (existing) {
      await tx.modelCallAttempt.updateMany({
        where: { id: existing.id, status: { in: MUTABLE_MODEL_CALL_STATUSES } },
        data: { status: 'DISPATCHED', dispatched_at: new Date() },
      });
    } else {
      await tx.modelCallAttempt.create({
        data: {
          user_id: reservation.user_id,
          run_id: reservation.run_id,
          call_attempt_key: `reservation:${args.reservationId}`,
          task_kind: reservation.node,
          model: reservation.model,
          provider: 'openrouter',
          status: 'DISPATCHED',
          reservation_id: args.reservationId,
          reserved_usd: reservation.max_usd,
          dispatched_at: new Date(),
        },
      });
    }
  }, { timeout: 10_000, maxWait: 5_000 });
}

export const DISPATCH_STATUSES = ['NOT_DISPATCHED', 'DISPATCHED', 'SETTLED', 'OUTCOME_UNKNOWN'] as const;
export type DispatchStatus = (typeof DISPATCH_STATUSES)[number];
export const PRE_DISPATCH_STATUSES = new Set<string>(['NOT_DISPATCHED']);
export const DISPATCHED_OR_UNKNOWN_STATUSES = new Set<string>(['DISPATCHED', 'OUTCOME_UNKNOWN', 'UNKNOWN_COST']);

// ModelCallAttempt statuses that are safe to mutate. Never overwrite terminal
// (SETTLED, BLOCKED, RELEASED, RECONCILED) or legacy RESERVED attempts.
const MUTABLE_MODEL_CALL_STATUSES: string[] = ['NOT_DISPATCHED', 'DISPATCHED', 'OUTCOME_UNKNOWN', 'UNKNOWN_COST'];

// How long an OUTCOME_UNKNOWN reservation is held before it can be released
// without operator reconciliation. Old local-denial reservations that were
// incorrectly held for 365 days are identified by the reconciliation tool and
// must not be re-held by this TTL.
export const OUTCOME_UNKNOWN_HOLD_MS = 24 * 60 * 60 * 1000;

/**
 * Report that a model call has finished with an uncertain cost. This is the
 * fail-closed path after a provider request has been dispatched and we lost the
 * response. If the attempt was never dispatched (e.g. auth, consent, policy or
 * sanitization denied the request before the fetch), the reservation is
 * released and the attempt records zero cost instead of becoming OUTCOME_UNKNOWN.
 */
export async function markModelOutcomeUnknown(reservationId: string, error: unknown) {
  const errorCode = error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240);
  const attempt = await prisma.modelCallAttempt.findFirst({
    where: { reservation_id: reservationId },
    orderBy: { created_at: 'desc' },
  });

  // No attempt means the dispatch record was never created: treat as pre-dispatch.
  if (!attempt) {
    await releaseBudget(reservationId).catch(() => {});
    return { status: 'RELEASED' as const, hold: false };
  }

  if (PRE_DISPATCH_STATUSES.has(attempt.status as DispatchStatus)) {
    // Local failure before the provider fetch: release the reservation and record
    // zero actual cost. Never create an UNKNOWN_COST or RunCost row.
    await prisma.$transaction([
      prisma.modelCallAttempt.updateMany({
        where: { id: attempt.id, status: 'NOT_DISPATCHED' },
        data: { actual_usd: 0, error_code: errorCode },
      }),
      prisma.budgetReservation.updateMany({
        where: { id: reservationId, status: 'RESERVED' },
        data: { status: 'RELEASED' },
      }),
    ]).catch(() => {});
    await releaseBudget(reservationId).catch(() => {});
    return { status: 'RELEASED' as const, hold: false };
  }

  if (DISPATCHED_OR_UNKNOWN_STATUSES.has(attempt.status as DispatchStatus)) {
    const holdUntil = new Date(Date.now() + OUTCOME_UNKNOWN_HOLD_MS);
    await prisma.$transaction([
      prisma.budgetReservation.updateMany({
        where: { id: reservationId, status: 'RESERVED' },
        data: { expires_at: holdUntil },
      }),
      prisma.modelCallAttempt.updateMany({
        where: { id: attempt.id, status: { in: Array.from(DISPATCHED_OR_UNKNOWN_STATUSES) } },
        data: { status: 'OUTCOME_UNKNOWN', error_code: errorCode },
      }),
    ]);
    return { status: 'OUTCOME_UNKNOWN' as const, hold: true };
  }

  // Already settled (SETTLED / RECONCILED) or released: idempotent.
  return { status: attempt.status, hold: false };
}

/** Backward-compatible alias for the post-dispatch outcome handler. */
export const markModelCostUnknown = markModelOutcomeUnknown;

export async function releaseBudget(reservationId: string) {
  const activeExternalRun = await prisma.externalAgentRun.findFirst({
    where: {
      budget_reservation_id: reservationId,
      status: {
        in: [
          'PENDING',
          'STARTING',
          'RUNNING',
          'CREATE_UNCERTAIN',
          'UNKNOWN_EXTERNAL_STATE',
        ],
      },
    },
    select: { id: true },
  });
  if (activeExternalRun) return false;

  const attempt = await prisma.modelCallAttempt.findFirst({
    where: { reservation_id: reservationId },
    orderBy: { created_at: 'desc' },
  });
  if (attempt && DISPATCHED_OR_UNKNOWN_STATUSES.has(attempt.status)) {
    return false;
  }

  const updates: Prisma.PrismaPromise<Prisma.BatchPayload>[] = [
    prisma.budgetReservation.updateMany({
      where: { id: reservationId, status: 'RESERVED' },
      data: { status: 'RELEASED' },
    }),
  ];
  if (attempt?.status === 'NOT_DISPATCHED') {
    updates.push(
      prisma.modelCallAttempt.updateMany({
        where: { id: attempt.id, status: 'NOT_DISPATCHED' },
        data: { actual_usd: 0 },
      }),
    );
  }
  await prisma.$transaction(updates);
  return true;
}

/** Return the persistent dispatch status for a reservation. */
export async function getDispatchStatus(reservationId: string) {
  const [reservation, attempt] = await Promise.all([
    prisma.budgetReservation.findUnique({ where: { id: reservationId } }),
    prisma.modelCallAttempt.findFirst({
      where: { reservation_id: reservationId },
      orderBy: { created_at: 'desc' },
    }),
  ]);
  const status = (attempt?.status ?? 'NOT_DISPATCHED') as DispatchStatus | string;
  return {
    reservationId,
    reservationStatus: reservation?.status ?? null,
    dispatchStatus: status,
    dispatchedAt: attempt?.dispatched_at ?? null,
    reservedUsd: attempt?.reserved_usd ?? reservation?.max_usd ?? 0,
    actualUsd: attempt?.actual_usd ?? 0,
    errorCode: attempt?.error_code ?? null,
  };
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

export async function spentToday(userId?: string, now = new Date()): Promise<number> {
  const { start, end } = stockholmBudgetWindow(now);
  const agg = await prisma.runCost.aggregate({
    where: { ...(userId ? { user_id: userId } : {}), occurred_at: { gte: start, lt: end } },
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
  const { start: dayStart, end: dayEnd } = stockholmBudgetWindow(now);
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
      where: { ...(userId ? { user_id: userId } : {}), status: 'RESERVED', expires_at: { gte: now }, created_at: { gte: dayStart, lt: dayEnd } },
      _sum: { max_usd: true },
    }),
  ]);
  const runReservedUsd = runReserved._sum.max_usd ?? 0;
  const dayReservedUsd = dayReserved._sum.max_usd ?? 0;
  const rc = scope.runCapUsd;
  const dc = dayCap();
  const withinBudget = rc > 0
    && dc > 0
    && runUsd + runReservedUsd < rc
    && dayUsd + dayReservedUsd < dc;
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
