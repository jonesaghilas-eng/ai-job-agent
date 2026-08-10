import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execSync } from 'node:child_process';

export interface ReleaseIdentity {
  releaseId: string;
  buildSha: string;
  schemaVersion: string;
  schemaHash: string;
  configHash: string;
  runtimePolicyHash: string;
  dependencyHash: string;
  source: 'manifest' | 'fallback';
}

interface PartialManifest {
  releaseId?: string;
  buildSha?: string;
  schemaVersion?: string;
  schemaHash?: string;
  configHash?: string;
  runtimePolicyHash?: string;
  dependencyHash?: string;
  // release-manifest.json (Resources/release-manifest.json) uses commitId.
  commitId?: string;
  // Shell-style keys are also accepted.
  NEXUS_RELEASE_ID?: string;
  NEXUS_BUILD_SHA?: string;
  NEXUS_SCHEMA_VERSION?: string;
  NEXUS_SCHEMA_HASH?: string;
  NEXUS_CONFIG_HASH?: string;
  NEXUS_RUNTIME_POLICY_HASH?: string;
  NEXUS_DEPENDENCY_HASH?: string;
}

let cached: ReleaseIdentity | null = null;

/**
 * Release identity is derived from files in the process's current working
 * directory. The local launch scripts (run-local-stack.sh,
 * nexus-desktop-service.sh, run-isolated-matrix.sh) all cd into the runtime
 * root before starting the server/worker, so process.cwd() is the correct root
 * both in a dev checkout and inside a packaged app bundle.
 *
 * To keep Next.js's file tracer from conservatively tracing the whole project,
 * every filesystem path must start with process.cwd() and a literal subfolder
 * (e.g. path.join(process.cwd(), 'package.json')). Loops that read a directory
 * are scoped to a single literal directory; no path component is computed from
 * an environment variable or from import.meta.url.
 */

function isSha256(value: string | undefined): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

function isBuildId(value: string | undefined): value is string {
  return typeof value === 'string'
    && (/^[a-f0-9]{40}$/i.test(value) || /^assemble-[a-f0-9]{64}$/i.test(value));
}

function parseShellManifest(contents: string): PartialManifest {
  const manifest: PartialManifest = {};
  for (const line of contents.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([A-Za-z0-9_]+)=(.*)$/);
    if (!match) continue;
    const [, key, raw] = match;
    const value = raw.replace(/^["']|["']$/g, '');
    (manifest as Record<string, string>)[key] = value;
  }
  return manifest;
}

function readManifestContents(contents: string): PartialManifest {
  const trimmed = contents.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(contents) as PartialManifest;
  }
  return parseShellManifest(contents);
}

function pickValue(manifest: PartialManifest, camel: keyof PartialManifest, shell: keyof PartialManifest): string | undefined {
  return (manifest[camel] as string | undefined)
    ?? (manifest[shell] as string | undefined);
}

function manifestToIdentity(manifest: PartialManifest, source: 'manifest' | 'fallback'): ReleaseIdentity | null {
  const buildSha = pickValue(manifest, 'buildSha', 'NEXUS_BUILD_SHA')
    ?? manifest.commitId;
  const schemaVersion = pickValue(manifest, 'schemaVersion', 'NEXUS_SCHEMA_VERSION');
  const schemaHash = pickValue(manifest, 'schemaHash', 'NEXUS_SCHEMA_HASH');
  const configHash = pickValue(manifest, 'configHash', 'NEXUS_CONFIG_HASH');
  const runtimePolicyHash = pickValue(manifest, 'runtimePolicyHash', 'NEXUS_RUNTIME_POLICY_HASH');
  const dependencyHash = pickValue(manifest, 'dependencyHash', 'NEXUS_DEPENDENCY_HASH');
  let releaseId = pickValue(manifest, 'releaseId', 'NEXUS_RELEASE_ID');

  if (!isBuildId(buildSha)) return null;
  if (!schemaVersion || /^\d{3}_.+\.sql$/.test(schemaVersion) === false) return null;
  if (!isSha256(schemaHash) || !isSha256(configHash) || !isSha256(dependencyHash)) return null;
  // Packaged manifests may not contain the runtime policy hash; it is derived
  // at runtime from the process environment when absent.
  const finalRuntimePolicyHash = isSha256(runtimePolicyHash) ? runtimePolicyHash : deriveRuntimePolicyHash();
  if (!releaseId || !releaseId.includes(buildSha) || !releaseId.includes(schemaVersion)) {
    const version = readPackageVersion();
    releaseId = `nexus-${version}-${buildSha}-${schemaVersion}`;
  }
  return {
    releaseId,
    buildSha,
    schemaVersion,
    schemaHash,
    configHash,
    runtimePolicyHash: finalRuntimePolicyHash,
    dependencyHash,
    source,
  };
}

function gitBuildSha(): string {
  try {
    return execSync('git rev-parse HEAD', {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 5_000,
    }).trim();
  } catch {
    return 'local';
  }
}

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function envSchemaIdentity(): { version: string; hash: string } | null {
  const version = process.env.NEXUS_SCHEMA_VERSION;
  const hash = process.env.NEXUS_SCHEMA_HASH;
  if (version && /^\d{3}_.+\.sql$/.test(version) && isSha256(hash)) {
    return { version, hash };
  }
  return null;
}

function deriveDependencyHash(): string {
  const envHash = process.env.NEXUS_DEPENDENCY_HASH;
  if (isSha256(envHash)) return envHash;

  const inputs = [
    path.join(process.cwd(), 'package-lock.json'),
    path.join(process.cwd(), 'worker', 'package-lock.json'),
    path.join(process.cwd(), 'mac-app', 'skyvern-requirements.lock'),
  ];
  let allPresent = true;
  const material = inputs
    .map((file) => {
      if (!fs.existsSync(file)) {
        allPresent = false;
        return '';
      }
      return `${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}\n`;
    })
    .join('');
  if (!allPresent || material === '') return 'UNLOCKED';
  return createHash('sha256').update(material).digest('hex');
}

function deriveConfigHash(): string {
  // The release-time config hash must be identical to the packaging-time
  // derivation in mac-app/load-release-identity.sh.  It is intentionally derived
  // from canonical defaults, not mutable runtime env, so a release identity is
  // stable across user-specific runtime configuration changes.
  const material = [
    'mode=desktop',
    'user=',
    'browser.concurrency=1',
    'browser.stagehandEnabled=false',
    'browser.stagehandOwned=false',
    'browser.skyvernEnabled=false',
    'browser.headless=true',
    'model.normal=deepseek/deepseek-v4-flash',
    'model.vision=qwen/qwen3-vl-8b-instruct',
    'budget.daily=0.03',
    'budget.mission=0.01',
    'budget.vision=0.005',
  ].join('\n') + '\n';
  return createHash('sha256').update(material).digest('hex');
}

function envBuildSha(): string | undefined {
  const value = process.env.NEXUS_BUILD_SHA;
  if (isBuildId(value)) return value;
  return undefined;
}

function envConfigHash(): string | undefined {
  const value = process.env.NEXUS_CONFIG_HASH;
  if (isSha256(value)) return value;
  return undefined;
}

function envRuntimePolicyHash(): string | undefined {
  const value = process.env.NEXUS_RUNTIME_POLICY_HASH;
  if (isSha256(value)) return value;
  return undefined;
}

function deriveRuntimePolicyHash(): string {
  // Runtime policy hash captures the mutable runtime settings that affect
  // readiness/audit without changing the immutable release identity.  It must
  // mirror the shell derivation in mac-app/load-release-identity.sh.
  const material = [
    `mode=${process.env.NEXUS_DESKTOP_RUNTIME === 'true' ? 'desktop' : process.env.NODE_ENV === 'development' ? 'development' : 'server'}`,
    `user=${process.env.NEXUS_LOCAL_USER_EMAIL ?? ''}`,
    `browser.stagehandEnabled=${process.env.STAGEHAND_ENABLED ?? 'false'}`,
    `browser.stagehandOwned=${process.env.STAGEHAND_OWNED ?? 'false'}`,
    `browser.skyvernEnabled=${process.env.SKYVERN_ENABLED ?? 'false'}`,
    `browser.headless=${process.env.HEADLESS ?? 'true'}`,
    `model.normal=${process.env.NEXUS_NORMAL_MODEL ?? 'deepseek/deepseek-v4-flash'}`,
    `model.vision=${process.env.NEXUS_VISION_MODEL ?? 'qwen/qwen3-vl-8b-instruct'}`,
    `budget.daily=${process.env.NEXUS_DAILY_BUDGET_USD ?? '0.03'}`,
    `budget.mission=${process.env.NEXUS_RUN_BUDGET_USD ?? '0.01'}`,
    `budget.vision=${process.env.NEXUS_VISION_BUDGET_USD ?? '0.005'}`,
  ].join('\n') + '\n';
  return createHash('sha256').update(material).digest('hex');
}

function deriveFallbackIdentity(): ReleaseIdentity | null {
  const buildSha = envBuildSha() ?? gitBuildSha();
  if (!isBuildId(buildSha)) return null;
  const schema = envSchemaIdentity();
  if (!schema) return null;
  const dependencyHash = deriveDependencyHash();
  if (dependencyHash === 'UNLOCKED') return null;
  const configHash = envConfigHash() ?? deriveConfigHash();
  const runtimePolicyHash = envRuntimePolicyHash() ?? deriveRuntimePolicyHash();
  const version = readPackageVersion();
  const releaseId = `nexus-${version}-${buildSha}-${schema.version}`;
  return {
    releaseId,
    buildSha,
    schemaVersion: schema.version,
    schemaHash: schema.hash,
    configHash,
    runtimePolicyHash,
    dependencyHash,
    source: 'fallback',
  };
}

export function loadReleaseIdentity(): ReleaseIdentity {
  if (cached) return cached;

  // Packaged runtime: the server/worker cd into the runtime root and the
  // .nexus-release-build manifest sits next to the .nexus-packaged-runtime marker.
  if (fs.existsSync(path.join(process.cwd(), '.nexus-packaged-runtime'))) {
    let identity: ReleaseIdentity | null = null;
    try {
      const contents = fs.readFileSync(path.join(process.cwd(), '.nexus-release-build'), 'utf8');
      identity = manifestToIdentity(readManifestContents(contents), 'manifest');
    } catch { /* ignored */ }
    if (identity) {
      cached = identity;
      return identity;
    }
  }

  // Dev checkout or packaged fallback.
  let identity: ReleaseIdentity | null = null;
  try {
    const contents = fs.readFileSync(path.join(process.cwd(), '.nexus-release-build'), 'utf8');
    identity = manifestToIdentity(readManifestContents(contents), 'manifest');
  } catch { /* ignored */ }
  if (!identity) {
    try {
      const contents = fs.readFileSync(path.join(process.cwd(), 'mac-app', '.nexus-release-build'), 'utf8');
      identity = manifestToIdentity(readManifestContents(contents), 'manifest');
    } catch { /* ignored */ }
  }
  if (identity) {
    cached = identity;
    return identity;
  }

  const fallback = deriveFallbackIdentity();
  if (!fallback) {
    // Absolute last resort for an environment with no manifest, no git, and no
    // lockfiles.  This identity is deliberately non-production-ready and will
    // fail the release_identity readiness check.
    cached = {
      releaseId: `nexus-0.1.0-local-${randomUUID()}`,
      buildSha: 'local',
      schemaVersion: '000_unknown.sql',
      schemaHash: '0'.repeat(64),
      configHash: '0'.repeat(64),
      runtimePolicyHash: '0'.repeat(64),
      dependencyHash: 'UNLOCKED',
      source: 'fallback',
    };
    return cached;
  }
  cached = fallback;
  return cached;
}

export function releaseId(): string {
  return loadReleaseIdentity().releaseId;
}

export function resetReleaseIdentityForTests(): void {
  cached = null;
}
