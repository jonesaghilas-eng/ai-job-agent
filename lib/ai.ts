import { generateText, generateObject, type LanguageModel, type LanguageModelUsage } from 'ai';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createXai } from '@ai-sdk/xai';
import type { z } from 'zod';
import { providerFromModel, type ProviderId } from './providers';
import { isProviderHealthy, markProviderError } from './provider-health';
import { estimateModelCallUsd, reserveBudget, reconcileBudget, releaseBudget } from './budget';
import { logger } from '@/lib/logger';

/**
 * The universal LLM engine.
 *
 * Every model call in the app goes through here. We call each provider's API
 * DIRECTLY with the user's own key: no gateway in between, the
 * BYOK behind paid credits on the Hobby plan, which broke every AI call. Direct
 * calls use the key the user already pays for.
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

/** Build a LanguageModel that talks directly to the provider with the user's key.
 *  Exported so provider-agnostic callers (e.g. the Telegram agent) can build a
 *  model for whichever provider the user's active key belongs to. */
export function resolveModel(cfg: LlmConfig): LanguageModel {
  const id = bareModelId(cfg.model);
  switch (cfg.provider) {
    case 'deepseek':
      return createDeepSeek({ apiKey: cfg.apiKey })(id);
    case 'openai':
      return createOpenAI({ apiKey: cfg.apiKey })(id);
    case 'alibaba':
      // .chat() forces the Chat Completions API — @ai-sdk/openai's default is the
      // OpenAI Responses API, which DashScope's compatible-mode doesn't implement
      // (every call 400s). Qwen through compat-mode must be chat completions.
      return createOpenAI({ apiKey: cfg.apiKey, baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' }).chat(id);
    case 'anthropic':
      return createAnthropic({ apiKey: cfg.apiKey })(id);
    case 'xai':
      return createXai({ apiKey: cfg.apiKey })(id);
    case 'openrouter':
      // OpenRouter is an OpenAI-compatible gateway; the model id carries the
      // upstream provider/model slug (e.g. "qwen/qwen3.7-plus") after we strip
      // our own "openrouter/" prefix. Force Chat Completions: OpenRouter's
      // broad model catalogue supports that contract consistently, while the
      // SDK's default Responses API can hang or reject structured Qwen calls.
      return createOpenAI({ apiKey: cfg.apiKey, baseURL: 'https://openrouter.ai/api/v1' }).chat(id);
    default:
      throw new Error(`Unsupported provider: ${cfg.provider}`);
  }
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

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // fall through to regex extraction
    }
  }
  const match = trimmed.match(/```json\s*([\s\S]*?)```|```([\s\S]*?)```/);
  const inside = match ? (match[1] ?? match[2] ?? '').trim() : trimmed;
  const firstBrace = inside.indexOf('{');
  const firstBracket = inside.indexOf('[');
  const start = firstBrace === -1 ? firstBracket : firstBracket === -1 ? firstBrace : Math.min(firstBrace, firstBracket);
  if (start === -1) return undefined;
  const lastBrace = inside.lastIndexOf('}');
  const lastBracket = inside.lastIndexOf(']');
  const end = Math.max(lastBrace, lastBracket);
  if (end === -1 || end <= start) return undefined;
  const candidate = inside.slice(start, end + 1);
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

async function generateTextForConfig(cfg: LlmConfig, opts: CallOptions) {
  const result = await generateText({
    model: resolveModel(cfg),
    system: opts.system,
    prompt: opts.prompt,
    maxOutputTokens: opts.maxTokens ?? 4096,
    abortSignal: opts.signal ?? AbortSignal.timeout(llmTimeoutMs()),
  });
  return { text: result.text, usage: result.usage as LanguageModelUsage };
}

async function generateObjectForConfig<T>(cfg: LlmConfig, opts: CallOptions & { schema: z.ZodType<T> }) {
  const result = await generateObject({
    model: resolveModel(cfg),
    schema: opts.schema,
    // Several OpenAI-compatible providers (notably Qwen through OpenRouter)
    // reject response_format=json_object unless a message explicitly mentions
    // JSON. Keep this invariant in the universal wrapper so every structured
    // task behaves consistently across providers.
    system: `${opts.system}\n\nReturn only valid JSON matching the requested schema.`,
    prompt: opts.prompt,
    maxOutputTokens: opts.maxTokens ?? 4096,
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
    const result = await withTimeout('generateObject', generateObjectForConfig(modelCfg, opts), llmTimeoutMs());
    return result;
  } catch (error) {
    // Some providers/models don't reliably support structured generation. Try
    // generating text and parsing the JSON ourselves before giving up.
    try {
      const textResult = await withTimeout(
        'generateTextFallback',
        generateTextForConfig(modelCfg, {
          ...opts,
          system: `${opts.system}\n\nReturn only valid JSON matching the requested schema. Do not include markdown, explanations, or code fences.`,
        }),
        llmTimeoutMs(),
      );
      const extracted = extractJson(textResult.text);
      const parsed = opts.schema.safeParse(extracted);
      if (parsed.success) {
        return { object: parsed.data, usage: textResult.usage };
      }
    } catch {
      // fall through to mark provider and throw the original error
    }
    markProviderError(provider, error);
    throw error;
  }
}

export async function runText(cfg: LlmConfig, opts: CallOptions) {
  const candidates = [cfg.model, ...(cfg.fallbackModels ?? [])];
  let lastError: unknown = new Error('No model candidates configured');
  for (const modelId of candidates) {
    const reservation = opts.budget && cfg.userId
      ? await reserveBudget({
          userId: cfg.userId,
          runId: opts.budget.runId,
          node: opts.budget.node,
          model: modelId,
          maxUsd: opts.budget.maxUsd ?? estimateModelCallUsd({
            model: modelId,
            inputChars: opts.system.length + opts.prompt.length,
            maxOutputTokens: opts.maxTokens ?? 4096,
          }),
          vision: opts.budget.vision,
        })
      : null;
    try {
      const result = await tryTextModel(cfg, opts, modelId);
      if (reservation) await reconcileBudget(reservation.id, modelId, result.usage);
      return { text: result.text, usage: result.usage, model: modelId };
    } catch (error) {
      if (reservation) await releaseBudget(reservation.id).catch(() => {});
      lastError = error;
      logger.warn(`runText failed for ${modelId}:`, { error: error instanceof Error ? error.message : String(error) });
    }
  }
  throw lastError;
}

export async function runObject<T>(
  cfg: LlmConfig,
  opts: CallOptions & { schema: z.ZodType<T> },
) {
  const candidates = [cfg.model, ...(cfg.fallbackModels ?? [])];
  let lastError: unknown = new Error('No model candidates configured');
  for (const modelId of candidates) {
    const reservation = opts.budget && cfg.userId
      ? await reserveBudget({
          userId: cfg.userId,
          runId: opts.budget.runId,
          node: opts.budget.node,
          model: modelId,
          maxUsd: opts.budget.maxUsd ?? estimateModelCallUsd({
            model: modelId,
            inputChars: opts.system.length + opts.prompt.length,
            maxOutputTokens: opts.maxTokens ?? 4096,
          }),
          vision: opts.budget.vision,
        })
      : null;
    try {
      const result = await tryObjectModel(cfg, opts, modelId);
      if (reservation) await reconcileBudget(reservation.id, modelId, result.usage);
      return { object: result.object, usage: result.usage, model: modelId };
    } catch (error) {
      if (reservation) await releaseBudget(reservation.id).catch(() => {});
      lastError = error;
      logger.warn(`runObject failed for ${modelId}:`, { error: error instanceof Error ? error.message : String(error) });
    }
  }
  throw lastError;
}
