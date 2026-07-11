import { generateText, generateObject, type LanguageModel } from 'ai';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createXai } from '@ai-sdk/xai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import type { z } from 'zod';
import { type ProviderId } from './providers';

/**
 * The universal LLM engine.
 *
 * Every model call in the app goes through here. We call each provider's API
 * DIRECTLY with the user's own key (no Vercel AI Gateway): the gateway gates
 * BYOK behind paid credits on the Hobby plan, which broke every AI call. Direct
 * calls use the key the user already pays for, with no extra Vercel billing.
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
}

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
    case 'google':
      return createGoogleGenerativeAI({ apiKey: cfg.apiKey })(id);
    case 'openrouter':
      return createOpenAI({
        apiKey: cfg.apiKey,
        baseURL: 'https://openrouter.ai/api/v1',
        headers: {
          'HTTP-Referer': process.env.OPENROUTER_SITE_URL ?? 'http://127.0.0.1:3210',
          'X-OpenRouter-Title': process.env.OPENROUTER_APP_TITLE ?? 'Nexus AI Job Agent',
        },
      }).chat(id);
    default:
      throw new Error(`Unsupported provider: ${cfg.provider}`);
  }
}

export async function runText(cfg: LlmConfig, opts: CallOptions) {
  const result = await generateText({
    model: resolveModel(cfg),
    system: opts.system,
    prompt: opts.prompt,
  });
  return { text: result.text, usage: result.usage };
}

export async function runObject<T>(
  cfg: LlmConfig,
  opts: CallOptions & { schema: z.ZodType<T> },
) {
  const result = await generateObject({
    model: resolveModel(cfg),
    schema: opts.schema,
    system: opts.system,
    prompt: opts.prompt,
  });
  return { object: result.object, usage: result.usage };
}
