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
  releaseId: string;
  buildSha: string;
  schemaVersion: string;
  schemaHash: string;
  dependencyHash: string;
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
    schemaVersion: process.env.NEXUS_SCHEMA_VERSION || 'unversioned',
    schemaHash: process.env.NEXUS_SCHEMA_HASH || 'UNLOCKED',
    dependencyHash: process.env.NEXUS_DEPENDENCY_HASH || 'UNLOCKED',
    appUrl: process.env.APP_URL || 'http://127.0.0.1:3210',
    userEmail: process.env.NEXUS_LOCAL_USER_EMAIL || null,
    browser: {
      concurrency: 1 as const,
      // Semantic browser assistance is a gated, prepare-only capability.  It
      // must never become active merely because a desktop runtime is resumed;
      // real-portal validation explicitly enables it for a reviewed pilot.
      stagehandEnabled: bool(process.env.STAGEHAND_ENABLED, false),
      stagehandOwned: bool(process.env.STAGEHAND_LOCAL_OWNED, true),
      skyvernEnabled: bool(process.env.SKYVERN_ENABLED, false),
      headless: bool(process.env.HEADLESS, true),
    },
    models: {
      normal: NEXUS_NORMAL_MODEL,
      vision: NEXUS_VISION_MODEL,
    },
    budgets: {
      dailyUsd: Math.min(0.03, Math.max(0, number(process.env.NEXUS_DAILY_BUDGET_USD, 0.03))),
      runUsd: Math.min(0.01, Math.max(0, number(process.env.NEXUS_RUN_BUDGET_USD, 0.01))),
      visionUsd: Math.min(0.005, Math.max(0, number(process.env.NEXUS_VISION_BUDGET_USD, 0.005))),
    },
  };
  const configHash = process.env.NEXUS_CONFIG_HASH
    || createHash('sha256').update(JSON.stringify(publicConfig)).digest('hex');
  const releaseId = process.env.NEXUS_RELEASE_ID || `nexus-local-${publicConfig.buildSha}-${publicConfig.schemaVersion}`;
  const resolved = Object.freeze({ ...publicConfig, releaseId, configHash }) as RuntimeConfig;
  cached = resolved;
  return resolved;
}

export function resetRuntimeConfigForTests(): void {
  cached = null;
}
