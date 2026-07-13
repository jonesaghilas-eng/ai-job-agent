import { prisma } from './db';
import { logger } from './logger';

/**
 * Runtime cost guard.
 *
 * Cost is non-deterministic — tool calls, retries, and looping connectors make a
 * static per-step estimate worthless. So we tally *actual* spend: one `RunCost`
 * row per real model call (`recordCost`), and a live sum checked at each node
 * (`budgetOk`) that trips a kill-switch before a run can quietly run away.
 *
 * Caps are env-tunable; set to 0 to disable a given cap:
 *   NEXUS_RUN_USD_CAP  (default 2.00)   per single run
 *   NEXUS_DAY_USD_CAP  (default 10.00)  rolling calendar day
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
const runCap = () => capFromEnv(process.env.NEXUS_RUN_USD_CAP, 2);
const dayCap = () => capFromEnv(process.env.NEXUS_DAY_USD_CAP, 10);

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

export async function spentOnRun(runId: string): Promise<number> {
  const agg = await prisma.runCost.aggregate({ where: { run_id: runId }, _sum: { usd: true } });
  return agg._sum.usd ?? 0;
}

export async function spentToday(): Promise<number> {
  // UTC day boundary so the cap is deterministic regardless of server timezone.
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const agg = await prisma.runCost.aggregate({
    where: { occurred_at: { gte: start } },
    _sum: { usd: true },
  });
  return agg._sum.usd ?? 0;
}

export interface BudgetStatus {
  runUsd: number;
  dayUsd: number;
  runCap: number;
  dayCap: number;
  withinBudget: boolean;
}

export async function budgetStatus(runId: string): Promise<BudgetStatus> {
  const [runUsd, dayUsd] = await Promise.all([spentOnRun(runId), spentToday()]);
  const rc = runCap();
  const dc = dayCap();
  const withinBudget = (rc <= 0 || runUsd < rc) && (dc <= 0 || dayUsd < dc);
  return { runUsd, dayUsd, runCap: rc, dayCap: dc, withinBudget };
}

/** Kill-switch check: true while there is headroom on both the run and day caps. */
export async function budgetOk(runId: string): Promise<boolean> {
  return (await budgetStatus(runId)).withinBudget;
}

/** Today's spend + the configured caps — for the UI budget panel. */
export async function dayBudget(): Promise<{ dayUsd: number; dayCap: number; runCap: number }> {
  return { dayUsd: await spentToday(), dayCap: dayCap(), runCap: runCap() };
}
