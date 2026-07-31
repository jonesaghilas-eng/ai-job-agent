/**
 * Pure provider/model registry — no SDK imports, safe to use in client
 * components (Settings/Profile dropdowns) without pulling the AI SDK into the
 * browser bundle. The runtime engine in `lib/ai.ts` re-exports these.
 */

export type ProviderId = 'openrouter';

export type ModelTier = 'cheap' | 'balanced' | 'premium';

export interface ModelOption {
  /** Full gateway model id, e.g. "deepseek/deepseek-v4-flash". */
  id: string;
  label: string;
  tier: ModelTier;
}

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  /** Placeholder shown in the key input. */
  keyHint: string;
  /** Where the user creates a key. */
  consoleUrl: string;
  /** Curated models (model ids fetched live from the gateway; refresh periodically). */
  models: ModelOption[];
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter · låst modellrutt',
    keyHint: 'sk-or-v1-…',
    consoleUrl: 'https://openrouter.ai/settings/keys',
    models: [
      { id: 'openrouter/deepseek/deepseek-v4-flash', label: 'DeepSeek V4 Flash', tier: 'cheap' },
      { id: 'openrouter/qwen/qwen3-vl-8b-instruct', label: 'Qwen3 VL 8B (endast visionseskalering)', tier: 'cheap' },
    ],
  },
};

export function isProviderId(value: string): value is ProviderId {
  return value === 'openrouter';
}

/** Derive the provider slug from a "provider/model" gateway id. */
export function providerFromModel(modelId: string): ProviderId | null {
  const slug = modelId.split('/')[0];
  return slug && isProviderId(slug) ? slug : null;
}
