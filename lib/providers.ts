/**
 * Pure provider/model registry — no SDK imports, safe to use in client
 * components (Settings/Profile dropdowns) without pulling the AI SDK into the
 * browser bundle. The runtime engine in `lib/ai.ts` re-exports these.
 */

export type ProviderId = 'anthropic' | 'openai' | 'xai' | 'deepseek' | 'alibaba' | 'openrouter';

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
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    keyHint: 'sk-ant-…',
    consoleUrl: 'https://console.anthropic.com/settings/keys',
    models: [
      { id: 'anthropic/claude-opus-4.8', label: 'Claude Opus 4.8', tier: 'premium' },
      { id: 'anthropic/claude-sonnet-4.6', label: 'Claude Sonnet 4.6', tier: 'balanced' },
    ],
  },
  openai: {
    id: 'openai',
    label: 'OpenAI (GPT)',
    keyHint: 'sk-…',
    consoleUrl: 'https://platform.openai.com/api-keys',
    models: [
      { id: 'openai/gpt-5.5', label: 'GPT-5.5', tier: 'premium' },
      { id: 'openai/gpt-5.4-mini', label: 'GPT-5.4 mini', tier: 'balanced' },
      { id: 'openai/gpt-5.4-nano', label: 'GPT-5.4 nano', tier: 'cheap' },
    ],
  },
  xai: {
    id: 'xai',
    label: 'xAI (Grok)',
    keyHint: 'xai-…',
    consoleUrl: 'https://console.x.ai',
    models: [{ id: 'xai/grok-4.3', label: 'Grok 4.3', tier: 'balanced' }],
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    keyHint: 'sk-…',
    consoleUrl: 'https://platform.deepseek.com/api_keys',
    // Real DeepSeek API model ids. deepseek-chat (V3) supports JSON/structured
    // output reliably and stays the default for scoring/strategy. R1 is exposed
    // as the deliberate expensive choice for text-only letter writing and rerank.
    models: [
      { id: 'deepseek/deepseek-chat', label: 'DeepSeek V3 (chat)', tier: 'cheap' },
      { id: 'deepseek/deepseek-reasoner', label: 'DeepSeek R1 (reasoner)', tier: 'premium' },
    ],
  },
  alibaba: {
    id: 'alibaba',
    label: 'Alibaba Cloud (Qwen)',
    keyHint: 'sk-…',
    consoleUrl: 'https://dashscope.console.aliyun.com/api-key',
    models: [
      { id: 'alibaba/qwen-vl-max', label: 'Qwen VL Max (Vision)', tier: 'premium' },
      { id: 'alibaba/qwen-vl-plus', label: 'Qwen VL Plus (Vision)', tier: 'balanced' },
      { id: 'alibaba/qwen-max', label: 'Qwen Max', tier: 'premium' },
      { id: 'alibaba/qwen-plus', label: 'Qwen Plus', tier: 'balanced' },
    ],
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter (best-price Chinese models)',
    keyHint: 'sk-or-v1-…',
    consoleUrl: 'https://openrouter.ai/settings/keys',
    models: [
      // Vision-capable Qwen models — great for browser-agent work.
      { id: 'openrouter/qwen/qwen3.7-plus', label: 'Qwen 3.7 Plus (vision, balanced)', tier: 'balanced' },
      { id: 'openrouter/qwen/qwen3.7-max', label: 'Qwen 3.7 Max (vision, strong)', tier: 'premium' },
      { id: 'openrouter/qwen/qwen3.6-plus', label: 'Qwen 3.6 Plus (vision)', tier: 'balanced' },
      { id: 'openrouter/qwen/qwen3.6-35b-a3b', label: 'Qwen 3.6 35B A3B (vision, best value)', tier: 'balanced' },
      { id: 'openrouter/qwen/qwen3.5-9b', label: 'Qwen 3.5 9B (vision, ultra-cheap)', tier: 'cheap' },
      { id: 'openrouter/qwen/qwen3.5-flash-02-23', label: 'Qwen 3.5 Flash (vision, ultra-cheap)', tier: 'cheap' },
      // DeepSeek: extremely cheap text models; ideal for scoring/reranking.
      { id: 'openrouter/deepseek/deepseek-v4-flash', label: 'DeepSeek V4 Flash', tier: 'cheap' },
      { id: 'openrouter/deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro', tier: 'premium' },
      { id: 'openrouter/deepseek/deepseek-r1', label: 'DeepSeek R1 (reasoner)', tier: 'premium' },
      // Zhipu GLM — another strong Chinese option.
      { id: 'openrouter/z-ai/glm-5.2', label: 'GLM 5.2', tier: 'balanced' },
    ],
  },
};

export function isProviderId(value: string): value is ProviderId {
  return value in PROVIDERS;
}

/** Derive the provider slug from a "provider/model" gateway id. */
export function providerFromModel(modelId: string): ProviderId | null {
  const slug = modelId.split('/')[0];
  return slug && isProviderId(slug) ? slug : null;
}
