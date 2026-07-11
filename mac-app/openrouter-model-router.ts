import fs from 'node:fs';
import path from 'node:path';

/**
 * Dynamic, cost-aware model selection for the local Skyvern browser agent.
 *
 * OpenRouter exposes hundreds of models with live pricing and benchmark scores.
 * This router picks the cheapest-yet-capable Chinese vision model for the
 * local apply agent, so it never burns credits on an over-powered model or
 * wastes time on a model too weak to read web pages reliably.
 *
 * Selection criteria (all tunable via options):
 *   - must be a Chinese-provider model (Qwen, DeepSeek, GLM, Moonshot, ...)
 *   - must accept image input (Skyvern needs vision)
 *   - context window large enough for page screenshots + system prompt
 *   - intelligence index above a floor (we skip ultra-cheap duds)
 *   - best "smartness per dollar" (intelligence / average token price)
 *
 * The result is cached on disk for 24h so the sync script doesn't hammer
 * OpenRouter on every local stack restart.
 */

export interface ModelChoice {
  id: string;
  name: string;
  provider: string;
  avgPricePer1M: number;
  intelligenceIndex: number | null;
  contextLength: number;
  reason: string;
}

export interface RouterOptions {
  /** Required context window (default 32k). */
  minContext?: number;
  /** Whether the model must accept image input (default true for Skyvern). */
  requireVision?: boolean;
  /** Minimum Artificial Analysis intelligence index to be considered capable. */
  minIntelligence?: number;
  /** Hard price ceiling in USD per 1M averaged tokens. */
  maxUsdPer1MTokens?: number;
  /** How long to keep the cached choice, in ms (default 24h). */
  cacheTtlMs?: number;
  /** Disk path for the cache file. */
  cachePath?: string;
  /** Optional log/diagnostics callback. */
  log?: (msg: string) => void;
  /**
   * Routing mode.
   *   - economy: lowest price that clears the floor (most aggressive savings).
   *   - balanced: best intelligence-per-dollar (default).
   *   - quality: highest intelligence under the price ceiling.
   */
  mode?: 'economy' | 'balanced' | 'quality';
}

interface OpenRouterModel {
  id: string;
  name: string;
  context_length: number;
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
    modality?: string;
  };
  pricing?: {
    prompt?: string;
    completion?: string;
  };
  benchmarks?: {
    artificial_analysis?: {
      intelligence_index?: number;
    };
  };
  /** Capabilities this endpoint exposes — Skyvern needs tools and JSON/structured output. */
  supported_parameters?: string[];
  top_provider?: {
    is_moderated?: boolean;
  };
}

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

/** Providers we treat as Chinese for the purposes of this router. */
const CHINESE_PROVIDER_PREFIXES = [
  'qwen/',
  'deepseek/',
  'z-ai/',
  'moonshotai/',
  'bytedance/',
  'tencent/',
  'sensenova/',
  'internlm/',
  'baichuan/',
  'xverse/',
  '01-ai/',
];

/** Hand-picked fallbacks that are known to work with Skyvern's OpenAI-compatible layer. */
const FALLBACKS: ModelChoice[] = [
  {
    id: 'qwen/qwen3.7-plus',
    name: 'Qwen 3.7 Plus',
    provider: 'qwen',
    avgPricePer1M: 0.8,
    intelligenceIndex: 39,
    contextLength: 1_000_000,
    reason: 'fallback cheap vision model',
  },
  {
    id: 'qwen/qwen3.6-plus',
    name: 'Qwen 3.6 Plus',
    provider: 'qwen',
    avgPricePer1M: 1.1375,
    intelligenceIndex: 39.6,
    contextLength: 1_000_000,
    reason: 'fallback vision model',
  },
  {
    id: 'deepseek/deepseek-v4-flash',
    name: 'DeepSeek V4 Flash',
    provider: 'deepseek',
    avgPricePer1M: 0.1155,
    intelligenceIndex: 40.3,
    contextLength: 1_048_576,
    reason: 'fallback cheapest non-vision',
  },
];

function isChinese(modelId: string) {
  const lower = modelId.toLowerCase();
  return CHINESE_PROVIDER_PREFIXES.some((p) => lower.startsWith(p));
}

function hasVision(model: OpenRouterModel) {
  const mods = model.architecture?.input_modalities ?? [];
  return mods.includes('image');
}

function supportsAgent(model: OpenRouterModel) {
  const params = model.supported_parameters ?? [];
  // Skyvern's agent loop relies on tool calls and structured/JSON output.
  return params.includes('tools') && (params.includes('response_format') || params.includes('structured_outputs'));
}

function avgPrice(model: OpenRouterModel): number | null {
  const p = Number(model.pricing?.prompt ?? NaN);
  const c = Number(model.pricing?.completion ?? NaN);
  if (!Number.isFinite(p) || !Number.isFinite(c)) return null;
  if (p < 0 || c < 0) return null;
  return ((p + c) / 2) * 1_000_000; // USD per 1M averaged tokens
}

function intelligence(model: OpenRouterModel): number | null {
  const v = model.benchmarks?.artificial_analysis?.intelligence_index;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  // Many cheap-but-capable Chinese vision models don't have an Artificial Analysis
  // index yet. Estimate from price + model family so the router can still compare
  // them and pick the most economical option the user asked for.
  return estimateIntelligence(model);
}

/** Estimate a conservative intelligence floor for models OpenRouter hasn't benchmarked. */
function estimateIntelligence(model: OpenRouterModel): number {
  const avg = avgPrice(model);
  const name = model.name.toLowerCase();
  const id = model.id.toLowerCase();

  // Base from price: cheaper models are generally weaker. We keep the estimate
  // conservative so an un-benchmarked model does not accidentally outrank a
  // model with a real, measured intelligence index.
  let base = 18;
  if (avg != null) {
    if (avg < 0.15) base = 16;
    else if (avg < 0.3) base = 20;
    else if (avg < 0.6) base = 24;
    else if (avg < 1.0) base = 28;
    else if (avg < 1.5) base = 32;
    else if (avg < 2.5) base = 36;
    else base = 40;
  }

  // Family bumps
  if (/qwen[-_. ]*3\.?7/.test(id)) base += 4;
  else if (/qwen[-_. ]*3\.?6/.test(id)) base += 2;
  else if (/qwen[-_. ]*3\.?5[-_. ]*plus/.test(id)) base += 1;
  else if (/qwen[-_. ]*2\.?5/.test(id)) base -= 3;

  // Size bumps (larger vision models are usually stronger, but cap the effect
  // because cheap large models often underperform smaller tuned models).
  const sizeMatch = id.match(/(\d+)(?:b|billion)/);
  if (sizeMatch) {
    const size = Number(sizeMatch[1]);
    if (size >= 200) base += 3;
    else if (size >= 100) base += 2;
    else if (size >= 32) base += 1;
    else if (size >= 8) base += 0;
    else base -= 2;
  }

  // Variant adjustments
  if (/flash|lite/.test(name)) base -= 3;
  if (/max|ultra|thinking|reasoner|r1/.test(name)) base += 2;
  if (/distill/.test(name)) base -= 3;

  // Penalty for unverified models: real benchmarks are more trustworthy.
  if (!model.benchmarks?.artificial_analysis?.intelligence_index) {
    base -= 3;
  }

  return Math.min(55, Math.max(10, base));
}

function scoreValue(model: OpenRouterModel, avg: number): number {
  const intel = intelligence(model);
  if (intel == null) return 0;
  if (avg <= 0) return intel;
  return intel / avg;
}

interface CacheEntry {
  chosen: ModelChoice;
  fetchedAt: string;
}

function readCache(cachePath: string, ttlMs: number): ModelChoice | null {
  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const entry = JSON.parse(raw) as CacheEntry;
    const age = Date.now() - new Date(entry.fetchedAt).getTime();
    if (age >= 0 && age < ttlMs) return entry.chosen;
  } catch {
    // corrupt or missing cache — ignore and fetch fresh
  }
  return null;
}

function writeCache(cachePath: string, choice: ModelChoice) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const entry: CacheEntry = { chosen: choice, fetchedAt: new Date().toISOString() };
    fs.writeFileSync(cachePath, JSON.stringify(entry, null, 2), { mode: 0o600 });
  } catch {
    // caching is best-effort
  }
}

/**
 * Pick the model with the best intelligence-per-dollar among capable Chinese models.
 *
 * We require a minimum intelligence score so the agent doesn't waste retries on
 * a model that is cheap but too weak to understand job-application forms. Then
 * we maximize `intelligence / price` — the "smartest for the money" choice.
 */
function pickModel(models: OpenRouterModel[], opts: Required<RouterOptions>): ModelChoice | null {
  const candidates = models.filter((m) => {
    if (!isChinese(m.id)) return false;
    if (opts.requireVision && !hasVision(m)) return false;
    if (!supportsAgent(m)) return false;
    if (m.context_length < opts.minContext) return false;
    const avg = avgPrice(m);
    if (avg == null) return false;
    if (opts.maxUsdPer1MTokens > 0 && avg > opts.maxUsdPer1MTokens) return false;
    const intel = intelligence(m);
    if (intel == null) return false;
    if (intel < opts.minIntelligence) return false;
    return true;
  });

  if (candidates.length === 0) return null;

  // Route by mode: the user asked for the most economical model that is still
  // right for the job, so "economy" simply picks the cheapest candidate that
  // clears the capability floor. "balanced" maximises intelligence-per-dollar,
  // and "quality" picks the smartest model under the price ceiling.
  if (opts.mode === 'economy') {
    candidates.sort((a, b) => avgPrice(a)! - avgPrice(b)!);
  } else if (opts.mode === 'quality') {
    candidates.sort((a, b) => (intelligence(b) ?? 0) - (intelligence(a) ?? 0));
  } else {
    candidates.sort((a, b) => {
      const scoreA = scoreValue(a, avgPrice(a)!);
      const scoreB = scoreValue(b, avgPrice(b)!);
      return scoreB - scoreA;
    });
  }

  const chosen = candidates[0];
  const avg = avgPrice(chosen)!;
  const intel = intelligence(chosen);
  const provider = chosen.id.split('/')[0];

  return {
    id: chosen.id,
    name: chosen.name,
    provider,
    avgPricePer1M: avg,
    intelligenceIndex: intel,
    contextLength: chosen.context_length,
    reason: `chinese${opts.requireVision ? '+vision' : ''}, mode=${opts.mode}, intel=${intel ?? '?'}, price=$${avg.toFixed(2)}/1M tokens, value=${scoreValue(chosen, avg).toFixed(1)}`,
  };
}

export async function selectSkyvernModel(apiKey: string, opts: RouterOptions = {}): Promise<ModelChoice> {
  const options: Required<RouterOptions> = {
    minContext: opts.minContext ?? 32_768,
    requireVision: opts.requireVision ?? true,
    // Default floor ~25 keeps the browser agent competent enough for real
    // form-filling, while 'balanced' selects the best-value model above that
    // floor rather than the absolute cheapest (quality first, then price).
    minIntelligence: opts.minIntelligence ?? 25,
    maxUsdPer1MTokens: opts.maxUsdPer1MTokens ?? 0,
    cacheTtlMs: opts.cacheTtlMs ?? 24 * 60 * 60 * 1000,
    cachePath: opts.cachePath ?? path.join(import.meta.dirname, '..', '.nexus-local', 'openrouter-skyvern-model.json'),
    log: opts.log ?? (() => {}),
    mode: opts.mode ?? 'balanced',
  };

  const cached = readCache(options.cachePath, options.cacheTtlMs);
  if (cached) {
    options.log(`[router] using cached OpenRouter model: ${cached.id} (${cached.reason})`);
    return cached;
  }

  try {
    const url = new URL(OPENROUTER_MODELS_URL);
    url.searchParams.set('sort', 'intelligence-high-to-low');

    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'http://localhost',
        'X-Title': 'Nexus Local Agent',
      },
    });

    if (!res.ok) {
      throw new Error(`OpenRouter models API returned ${res.status}`);
    }

    const body = (await res.json()) as { data?: OpenRouterModel[] };
    const models = Array.isArray(body.data) ? body.data : [];

    const choice = pickModel(models, options);
    if (choice) {
      writeCache(options.cachePath, choice);
      options.log(`[router] selected OpenRouter model: ${choice.id} (${choice.reason})`);
      return choice;
    }

    options.log('[router] no Chinese vision model matched filters; using fallback');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    options.log(`[router] OpenRouter fetch failed (${msg}); using fallback`);
  }

  // Fallback: prefer the cheapest fallback that satisfies the vision/context floor.
  const fallback = FALLBACKS.find((m) => {
    if (options.requireVision && !m.id.includes('vl') && !m.reason.includes('vision')) {
      // deepseek-v4-flash is non-vision; skip if vision required unless nothing else works
      return false;
    }
    return m.contextLength >= options.minContext;
  }) ?? FALLBACKS[0];

  options.log(`[router] fallback model: ${fallback.id} (${fallback.reason})`);
  return fallback;
}
