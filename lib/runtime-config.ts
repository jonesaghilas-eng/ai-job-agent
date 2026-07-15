import { createHash } from 'node:crypto';

const bool = (value: string | undefined, fallback: boolean) => {
  if (value == null || value === '') return fallback;
  return value === 'true' || value === '1';
};

const number = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export const NEXUS_NORMAL_MODEL = 'deepseek/deepseek-v4-flash';
export const NEXUS_VISION_MODEL = 'qwen/qwen3-vl-8b-instruct';

export type RuntimeConfig = Readonly<{
  mode: 'desktop' | 'development' | 'server';
  buildSha: string;
  appUrl: string;
  userEmail: string | null;
  browser: {
    concurrency: 1;
    stagehandEnabled: boolean;
    stagehandOwned: boolean;
    skyvernEnabled: boolean;
    headless: boolean;
  };
  models: {
    normal: typeof NEXUS_NORMAL_MODEL;
    vision: typeof NEXUS_VISION_MODEL;
  };
  budgets: {
    dailyUsd: number;
    runUsd: number;
    visionUsd: number;
  };
  configHash: string;
}>;

let cached: RuntimeConfig | null = null;

export function runtimeConfig(): RuntimeConfig {
  if (cached) return cached;
  const mode: RuntimeConfig['mode'] = process.env.NEXUS_DESKTOP_RUNTIME === 'true'
    ? 'desktop'
    : process.env.NODE_ENV === 'development' ? 'development' : 'server';
  const publicConfig = {
    mode,
    buildSha: process.env.NEXUS_BUILD_SHA || process.env.VERCEL_GIT_COMMIT_SHA || 'local',
    appUrl: process.env.APP_URL || 'http://127.0.0.1:3210',
    userEmail: process.env.NEXUS_LOCAL_USER_EMAIL || null,
    browser: {
      concurrency: 1 as const,
      stagehandEnabled: bool(process.env.STAGEHAND_ENABLED, true),
      stagehandOwned: bool(process.env.STAGEHAND_LOCAL_OWNED, true),
      skyvernEnabled: bool(process.env.SKYVERN_ENABLED, false),
      headless: bool(process.env.HEADLESS, true),
    },
    models: {
      normal: NEXUS_NORMAL_MODEL,
      vision: NEXUS_VISION_MODEL,
    },
    budgets: {
      dailyUsd: number(process.env.NEXUS_DAILY_BUDGET_USD, 0.5),
      runUsd: number(process.env.NEXUS_RUN_BUDGET_USD, 0.15),
      visionUsd: number(process.env.NEXUS_VISION_BUDGET_USD, 0.03),
    },
  };
  const configHash = createHash('sha256').update(JSON.stringify(publicConfig)).digest('hex');
  const resolved = Object.freeze({ ...publicConfig, configHash }) as RuntimeConfig;
  cached = resolved;
  return resolved;
}

export function resetRuntimeConfigForTests(): void {
  cached = null;
}
