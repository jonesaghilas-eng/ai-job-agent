import { generateText, generateObject, type LanguageModel, type LanguageModelUsage } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { providerFromModel, type ProviderId } from './providers';
import { isProviderHealthy, markProviderError } from './provider-health';
import { estimateModelCallUsd, markModelCostUnknown, recordModelDispatch, reserveBudget, reconcileBudget, maxPriceFor } from './budget';
import { logger } from '@/lib/logger';
import { NEXUS_NORMAL_MODEL, NEXUS_VISION_MODEL } from './runtime-config';

/**
 * The universal LLM engine.
 *
 * Every model call in the app goes through here. The only production route is
 * the user's per-profile OpenRouter key plus the two pinned Nexus models.
 *
 * The model id is stored as `"provider/model"` (e.g. "deepseek/deepseek-chat");
 * we strip the provider prefix before handing the bare model id to the SDK.
 *
 * The provider/model registry is the pure (SDK-free) module `./providers`,
 * re-exported here so server code can import everything from `@/lib/ai`.
 */
export {
  PROVIDERS,
  isProviderId,
  providerFromModel,
  type ProviderId,
  type ModelTier,
  type ModelOption,
  type ProviderInfo,
} from './providers';

export interface LlmConfig {
  /** Provider that owns the supplied apiKey (must match the model's provider). */
  provider: ProviderId;
  /** Full gateway model id, e.g. "deepseek/deepseek-v4-flash". */
  model: string;
  /** Decrypted, user-supplied provider key — passed as request-scoped BYOK. */
  apiKey: string;
  /** Optional fallback model ids tried in order if the primary fails. */
  fallbackModels?: string[];
  /** End-user id for gateway spend attribution. */
  userId?: string;
}

interface CallOptions {
  system: string;
  prompt: string;
  /** Tags for gateway usage analytics, e.g. ["score", "score_v1"]. */
  tags?: string[];
  /** Optional AbortSignal for caller-controlled cancellation. */
  signal?: AbortSignal;
  /** Cap the number of generated tokens (OpenRouter credits are reserved against max_tokens). */
  maxTokens?: number;
  budget?: {
    runId: string;
    node: string;
    maxUsd?: number;
    vision?: boolean;
  };
}

const llmTimeoutMs = (): number => {
  const configured = Number(process.env.NEXUS_LLM_TIMEOUT_MS ?? 45_000);
  return Number.isFinite(configured) && configured >= 5_000 ? configured : 45_000;
};

/** Strip the "provider/" prefix to get the bare model id the SDK expects. */
function bareModelId(model: string): string {
  const slash = model.indexOf('/');
  return slash === -1 ? model : model.slice(slash + 1);
}

/**
 * OpenRouter needs a few top-level body keys that the OpenAI-compatible SDK
 * does not expose (`provider`, `reasoning`).  We inject them with a tiny fetch
 * wrapper while preserving the SDK's response handling.
 */
function openRouterFetchWrapper(modelId: string, baseFetch: typeof fetch = fetch): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    // Only intercept chat/completions calls to OpenRouter.
    if (!url.includes('openrouter.ai') || !url.endsWith('/chat/completions') || !init?.body) {
      return baseFetch(input, init);
    }
    try {
      const bodyText = typeof init.body === 'string' ? init.body : '';
      if (!bodyText) return baseFetch(input, init);
      const body = JSON.parse(bodyText);
      // Provider-routing and privacy policy.
      body.provider = openRouterProviderOptions(modelId);
      // Disable hidden reasoning so output tokens are used for the actual
      // response; OpenRouter accepts `reasoning.effort` and `reasoning.exclude`.
      if (body.reasoning_effort != null) {
        delete body.reasoning_effort;
      }
      body.reasoning = { effort: 'none', exclude: true };
      return baseFetch(input, { ...init, body: JSON.stringify(body) });
    } catch {
      // If anything goes wrong in the wrapper, fall back to the original body.
      return baseFetch(input, init);
    }
  };
}

/** Build a LanguageModel that talks directly to the provider with the user's key.
 *  Exported so provider-agnostic callers (e.g. the Telegram agent) can build a
 *  model for whichever provider the user's active key belongs to. */
export function resolveModel(cfg: LlmConfig): LanguageModel {
  const id = bareModelId(cfg.model);
  if (cfg.provider !== 'openrouter') throw new Error('MODEL_ROUTE_NOT_APPROVED');
  return createOpenAI({
    apiKey: cfg.apiKey,
    baseURL: 'https://openrouter.ai/api/v1',
    fetch: openRouterFetchWrapper(cfg.model),
  }).chat(id);
}

function modelConfig(cfg: LlmConfig, modelId: string): LlmConfig {
  const provider = providerFromModel(modelId) ?? cfg.provider;
  return { ...cfg, provider, model: modelId };
}

function withTimeout<T>(label: string, promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const APPROVED_MODELS = new Set([
  `openrouter/${NEXUS_NORMAL_MODEL}`,
  `openrouter/${NEXUS_VISION_MODEL}`,
]);

/**
 * Fixed output-token profiles (fail-closed; caller cannot exceed the cap).
 * These align with the locked beta task classes.
 */
const TASK_OUTPUT_TOKEN_PROFILE: Record<string, number> = {
  PAID_TEXT_SMOKE: 16,
  SCORE_JOB: 128,
  SCORE_BATCH: 128,
  SEARCH_PLAN: 512,
  STRATEGY: 512,
  PROFILE_COMPILE: 512,
  RESUME_SCAN: 512,
  COVER_LETTER_DRAFT: 700,
  GROUNDED_RESUME_BUILD: 700,
  GROUNDED_COVER_LETTER: 700,
  CRITIQUE_COVER_LETTER: 700,
};
const DEFAULT_OUTPUT_TOKENS = 512;

function outputTokenCap(node: string, requested?: number): number {
  const profile = TASK_OUTPUT_TOKEN_PROFILE[node] ?? DEFAULT_OUTPUT_TOKENS;
  if (requested == null) return profile;
  return Math.min(requested, profile);
}

function assertApprovedModelConfig(cfg: LlmConfig) {
  if (cfg.provider !== 'openrouter' || !APPROVED_MODELS.has(cfg.model) || (cfg.fallbackModels?.length ?? 0) > 0) {
    throw new Error('MODEL_ROUTE_NOT_APPROVED');
  }
}

function assertBudgetBinding(cfg: LlmConfig, opts: CallOptions): asserts opts is CallOptions & { budget: NonNullable<CallOptions['budget']> } {
  if (!cfg.userId || !opts.budget?.runId || !opts.budget.node) throw new Error('MODEL_BUDGET_BINDING_REQUIRED');
}

function openRouterProviderOptions(modelId: string) {
  return {
    // OpenRouter provider-routing metadata (sent as `provider` in the request
    // body when the OpenAI-compatible SDK forwards unknown top-level keys).
    allow_fallbacks: false,
    data_collection: 'deny',
    zdr: true,
    max_price: maxPriceFor(modelId),
  };
}

// OpenRouter exposes reasoning control via `reasoning.effort`; the OpenAI SDK
// passes the OpenAI-style `reasoning_effort` top-level key.  Keep it minimal
// for the pinned DeepSeek V4 Flash so output tokens are used for the answer
// rather than consumed by hidden reasoning.
const OPENROUTER_REASONING_OPTIONS = {
  reasoningEffort: 'none' as const,
};

async function generateTextForConfig(cfg: LlmConfig, opts: CallOptions) {
  const maxOutputTokens = outputTokenCap(opts.budget!.node, opts.maxTokens);
  const result = await generateText({
    model: resolveModel(cfg),
    system: opts.system,
    prompt: opts.prompt,
    maxOutputTokens,
    providerOptions: { openai: { provider: openRouterProviderOptions(bareModelId(cfg.model)), ...OPENROUTER_REASONING_OPTIONS } },
    abortSignal: opts.signal ?? AbortSignal.timeout(llmTimeoutMs()),
  });
  return { text: result.text, usage: result.usage as LanguageModelUsage };
}

async function generateObjectForConfig<T>(cfg: LlmConfig, opts: CallOptions & { schema: z.ZodType<T> }) {
  const maxOutputTokens = outputTokenCap(opts.budget!.node, opts.maxTokens);
  const result = await generateObject({
    model: resolveModel(cfg),
    schema: opts.schema,
    // Several OpenAI-compatible providers (notably Qwen through OpenRouter)
    // reject response_format=json_object unless a message explicitly mentions
    // JSON. Keep this invariant in the universal wrapper so every structured
    // task behaves consistently across providers.
    system: `${opts.system}\n\nReturn only valid JSON matching the requested schema.`,
    prompt: opts.prompt,
    maxOutputTokens,
    providerOptions: { openai: { provider: openRouterProviderOptions(bareModelId(cfg.model)), ...OPENROUTER_REASONING_OPTIONS } },
    abortSignal: opts.signal ?? AbortSignal.timeout(llmTimeoutMs()),
  });
  return { object: result.object, usage: result.usage as LanguageModelUsage };
}

/** Try a single model for a text call. Returns the result or throws. */
async function tryTextModel(cfg: LlmConfig, opts: CallOptions, modelId: string): Promise<{ text: string; usage: LanguageModelUsage }> {
  const provider = providerFromModel(modelId) ?? cfg.provider;
  if (!isProviderHealthy(provider)) {
    throw new Error(`Provider ${provider} is temporarily paused`);
  }
  const modelCfg = modelConfig(cfg, modelId);
  try {
    const result = await withTimeout('generateText', generateTextForConfig(modelCfg, opts), llmTimeoutMs());
    return result;
  } catch (error) {
    markProviderError(provider, error);
    throw error;
  }
}

/** Try a single model for an object call. Falls back to text + manual JSON parse if structured generation fails. */
async function tryObjectModel<T>(
  cfg: LlmConfig,
  opts: CallOptions & { schema: z.ZodType<T> },
  modelId: string,
): Promise<{ object: T; usage: LanguageModelUsage }> {
  const provider = providerFromModel(modelId) ?? cfg.provider;
  if (!isProviderHealthy(provider)) {
    throw new Error(`Provider ${provider} is temporarily paused`);
  }
  const modelCfg = modelConfig(cfg, modelId);
  try {
    return await withTimeout('generateObject', generateObjectForConfig(modelCfg, opts), llmTimeoutMs());
  } catch (error) {
    markProviderError(provider, error);
    throw error;
  }
}

export async function runText(cfg: LlmConfig, opts: CallOptions) {
  assertApprovedModelConfig(cfg);
  assertBudgetBinding(cfg, opts);
  const userId = cfg.userId!;
  const modelId = cfg.model;
  const callAttemptKey = `${opts.budget.runId}:${opts.budget.node}:${randomUUID()}`;
  const maxOutputTokens = outputTokenCap(opts.budget.node, opts.maxTokens);
  const reservation = await reserveBudget({
    userId,
    runId: opts.budget.runId,
    node: opts.budget.node,
    model: modelId,
    maxUsd: opts.budget.maxUsd ?? estimateModelCallUsd({
      model: modelId,
      inputChars: opts.system.length + opts.prompt.length,
      maxOutputTokens,
    }),
    vision: opts.budget.vision,
    idempotencyKey: callAttemptKey,
  });
  try {
    await recordModelDispatch({
      userId,
      runId: opts.budget.runId,
      reservationId: reservation.id,
      node: opts.budget.node,
      model: modelId,
      reservedUsd: reservation.max_usd,
      callAttemptKey,
    });
    const result = await tryTextModel(cfg, opts, modelId);
    if (reservation) await reconcileBudget(reservation.id, modelId, result.usage);
    return { text: result.text, usage: result.usage, model: modelId };
  } catch (error) {
    if (reservation) await markModelCostUnknown(reservation.id, error).catch(() => {});
    logger.warn(`runText failed for ${modelId}:`, { error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

export async function runObject<T>(
  cfg: LlmConfig,
  opts: CallOptions & { schema: z.ZodType<T> },
) {
  assertApprovedModelConfig(cfg);
  assertBudgetBinding(cfg, opts);
  const userId = cfg.userId!;
  const modelId = cfg.model;
  const callAttemptKey = `${opts.budget.runId}:${opts.budget.node}:${randomUUID()}`;
  const maxOutputTokens = outputTokenCap(opts.budget.node, opts.maxTokens);
  const reservation = await reserveBudget({
    userId,
    runId: opts.budget.runId,
    node: opts.budget.node,
    model: modelId,
    maxUsd: opts.budget.maxUsd ?? estimateModelCallUsd({
      model: modelId,
      inputChars: opts.system.length + opts.prompt.length,
      maxOutputTokens,
    }),
    vision: opts.budget.vision,
    idempotencyKey: callAttemptKey,
  });
  try {
    await recordModelDispatch({
      userId,
      runId: opts.budget.runId,
      reservationId: reservation.id,
      node: opts.budget.node,
      model: modelId,
      reservedUsd: reservation.max_usd,
      callAttemptKey,
    });
    const result = await tryObjectModel(cfg, opts, modelId);
    if (reservation) await reconcileBudget(reservation.id, modelId, result.usage);
    return { object: result.object, usage: result.usage, model: modelId };
  } catch (error) {
    if (reservation) await markModelCostUnknown(reservation.id, error).catch(() => {});
    logger.warn(`runObject failed for ${modelId}:`, { error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
