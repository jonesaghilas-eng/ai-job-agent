import { loadReleaseIdentity, resetReleaseIdentityForTests as resetReleaseIdentity } from './release-identity';
import { stagehandRuntimeEnabled, skyvernRuntimeEnabled } from './engine-capability';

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
  runtimePolicyHash: string;
}>;

let cached: RuntimeConfig | null = null;

export function runtimeConfig(): RuntimeConfig {
  if (cached) return cached;
  const mode: RuntimeConfig['mode'] = process.env.NEXUS_DESKTOP_RUNTIME === 'true'
    ? 'desktop'
    : process.env.NODE_ENV === 'development' ? 'development' : 'server';

  // Release identity is always sourced from an embedded manifest when one is
  // present.  In a dev checkout it falls back to a deterministic derivation from
  // git, migrations, and lockfiles, so the manifest (not mutable runtime env)
  // is the single source of truth for health/readiness and backup matching.
  const identity = loadReleaseIdentity();

  const publicConfig = {
    mode,
    releaseId: identity.releaseId,
    buildSha: identity.buildSha,
    schemaVersion: identity.schemaVersion,
    schemaHash: identity.schemaHash,
    dependencyHash: identity.dependencyHash,
    configHash: identity.configHash,
    appUrl: process.env.APP_URL || 'http://127.0.0.1:3210',
    userEmail: process.env.NEXUS_LOCAL_USER_EMAIL || null,
    runtimePolicyHash: identity.runtimePolicyHash,
    browser: {
      concurrency: 1 as const,
      // Engine readiness is a fail-closed runtime capability check.  It uses a
      // signed capability from the environment, never a standalone pilot flag.
      stagehandEnabled: stagehandRuntimeEnabled(),
      stagehandOwned: false,
      skyvernEnabled: skyvernRuntimeEnabled(),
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
  const resolved = Object.freeze({ ...publicConfig }) as RuntimeConfig;
  cached = resolved;
  return resolved;
}

export function resetRuntimeConfigForTests(): void {
  cached = null;
  resetReleaseIdentity();
}
