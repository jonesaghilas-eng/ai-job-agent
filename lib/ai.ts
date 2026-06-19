import { generateText, generateObject } from 'ai';
import type { z } from 'zod';
import { type ProviderId } from './providers';

/**
 * The universal LLM engine.
 *
 * Every model call in the app goes through here. We route through the Vercel
 * AI Gateway (the default global provider when `model` is a `"provider/model"`
 * string), and we attach the *user's own* provider key as request-scoped BYOK.
 * That means a user can paste a key from any supported provider and the engine
 * adapts automatically — no provider-specific code paths.
 *
 * Gateway BYOK shape (verified against @ai-sdk/gateway docs):
 *   providerOptions.gateway.byok = { '<provider>': [{ apiKey: '...' }] }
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

function gatewayOptions(cfg: LlmConfig, tags: string[]) {
  return {
    gateway: {
      byok: { [cfg.provider]: [{ apiKey: cfg.apiKey }] },
      ...(cfg.fallbackModels?.length ? { models: cfg.fallbackModels } : {}),
      ...(cfg.userId ? { user: cfg.userId } : {}),
      ...(tags.length ? { tags } : {}),
    },
  };
}

export async function runText(cfg: LlmConfig, opts: CallOptions) {
  const result = await generateText({
    model: cfg.model,
    system: opts.system,
    prompt: opts.prompt,
    providerOptions: gatewayOptions(cfg, opts.tags ?? []),
  });
  return { text: result.text, usage: result.usage };
}

export async function runObject<T>(
  cfg: LlmConfig,
  opts: CallOptions & { schema: z.ZodType<T> },
) {
  const result = await generateObject({
    model: cfg.model,
    schema: opts.schema,
    system: opts.system,
    prompt: opts.prompt,
    providerOptions: gatewayOptions(cfg, opts.tags ?? []),
  });
  return { object: result.object, usage: result.usage };
}
