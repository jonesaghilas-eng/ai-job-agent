export interface StagehandLlmSelection {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  provider?: string;
}

export interface StagehandModelDefaults {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export interface StagehandModelConfig {
  modelName: string;
  apiKey: string;
  baseURL?: string;
}

/**
 * Build the native Stagehand v3 model config used by both production and smoke
 * tests. OpenRouter model ids are carried behind Stagehand's DeepSeek AI-SDK
 * provider because that provider uses the compatible Chat Completions API.
 */
export function resolveStagehandModel(
  selection: StagehandLlmSelection | null | undefined,
  defaults: StagehandModelDefaults,
): StagehandModelConfig {
  const raw = selection?.model || defaults.model;
  const apiKey = selection?.apiKey || defaults.apiKey;

  if (selection?.provider === 'google' || raw.startsWith('google/')) {
    return {
      modelName: raw.startsWith('google/') ? raw : `google/${raw}`,
      apiKey,
    };
  }

  if (selection?.provider === 'openrouter' || raw.startsWith('qwen/') || raw.startsWith('deepseek/')) {
    return {
      modelName: raw.startsWith('deepseek/') ? raw : `deepseek/${raw}`,
      apiKey,
      baseURL: selection?.baseUrl || 'https://openrouter.ai/api/v1',
    };
  }

  return {
    modelName: raw.includes('/') ? raw : `deepseek/${raw}`,
    apiKey,
    baseURL: selection?.baseUrl || defaults.baseUrl,
  };
}
