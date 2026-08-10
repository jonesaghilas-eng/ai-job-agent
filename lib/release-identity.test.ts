import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { loadReleaseIdentity, resetReleaseIdentityForTests } from './release-identity';

const commitId = 'abcdef0123456789abcdef0123456789abcdef01';
const schemaVersion = '028_profile_section_state.sql';
const schemaHash = 'c'.repeat(64);
const configHash = 'd'.repeat(64);
const runtimePolicyHash = 'f'.repeat(64);
const dependencyHash = 'e'.repeat(64);
const releaseId = `nexus-0.1.0-${commitId}-${schemaVersion}`;

function withManifest(contents: string, run: () => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-release-'));
  const manifestPath = path.join(dir, '.nexus-release-build');
  fs.writeFileSync(manifestPath, contents);
  const previousCwd = process.cwd();
  const previousNodeEnv = (process.env as Record<string, string | undefined>).NODE_ENV;
  try {
    process.chdir(dir);
    (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
    resetReleaseIdentityForTests();
    run();
  } finally {
    process.chdir(previousCwd);
    if (previousNodeEnv === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
    else (process.env as Record<string, string | undefined>).NODE_ENV = previousNodeEnv;
    resetReleaseIdentityForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('release identity is read from an embedded JSON manifest', () => {
  withManifest(
    JSON.stringify({ releaseId, commitId, schemaVersion, schemaHash, configHash, runtimePolicyHash, dependencyHash }),
    () => {
      const identity = loadReleaseIdentity();
      assert.equal(identity.source, 'manifest');
      assert.equal(identity.releaseId, releaseId);
      assert.equal(identity.buildSha, commitId);
      assert.equal(identity.schemaVersion, schemaVersion);
      assert.equal(identity.schemaHash, schemaHash);
      assert.equal(identity.configHash, configHash);
      assert.equal(identity.runtimePolicyHash, runtimePolicyHash);
      assert.equal(identity.dependencyHash, dependencyHash);
    },
  );
});

test('release identity parses the packaged shell-style manifest', () => {
  withManifest(
    [
      'NEXUS_RELEASE_ID=' + releaseId,
      'NEXUS_BUILD_SHA=' + commitId,
      'NEXUS_SCHEMA_VERSION=' + schemaVersion,
      'NEXUS_SCHEMA_HASH=' + schemaHash,
      'NEXUS_CONFIG_HASH=' + configHash,
      'NEXUS_RUNTIME_POLICY_HASH=' + runtimePolicyHash,
      'NEXUS_DEPENDENCY_HASH=' + dependencyHash,
    ].join('\n'),
    () => {
      const identity = loadReleaseIdentity();
      assert.equal(identity.source, 'manifest');
      assert.equal(identity.buildSha, commitId);
      assert.equal(identity.schemaVersion, schemaVersion);
    },
  );
});

test('release identity falls back to a deterministic dev derivation', () => {
  const previousBuildSha = process.env.NEXUS_BUILD_SHA;
  const previousSchemaVersion = process.env.NEXUS_SCHEMA_VERSION;
  const previousSchemaHash = process.env.NEXUS_SCHEMA_HASH;
  const previousDepHash = process.env.NEXUS_DEPENDENCY_HASH;
  try {
    process.env.NEXUS_BUILD_SHA = commitId;
    process.env.NEXUS_SCHEMA_VERSION = schemaVersion;
    process.env.NEXUS_SCHEMA_HASH = schemaHash;
    process.env.NEXUS_DEPENDENCY_HASH = dependencyHash;
    resetReleaseIdentityForTests();
    const identity = loadReleaseIdentity();
    assert.equal(identity.source, 'fallback');
    assert.ok(identity.releaseId.startsWith('nexus-'));
    assert.ok(/^[a-f0-9]{40}$/i.test(identity.buildSha), identity.buildSha);
    assert.match(identity.schemaVersion, /^\d{3}_.+\.sql$/);
    assert.match(identity.schemaHash, /^[a-f0-9]{64}$/i);
    assert.match(identity.configHash, /^[a-f0-9]{64}$/i);
    assert.match(identity.runtimePolicyHash, /^[a-f0-9]{64}$/i);
    assert.match(identity.dependencyHash, /^[a-f0-9]{64}$/i);
  } finally {
    if (previousBuildSha === undefined) delete process.env.NEXUS_BUILD_SHA;
    else process.env.NEXUS_BUILD_SHA = previousBuildSha;
    if (previousSchemaVersion === undefined) delete process.env.NEXUS_SCHEMA_VERSION;
    else process.env.NEXUS_SCHEMA_VERSION = previousSchemaVersion;
    if (previousSchemaHash === undefined) delete process.env.NEXUS_SCHEMA_HASH;
    else process.env.NEXUS_SCHEMA_HASH = previousSchemaHash;
    if (previousDepHash === undefined) delete process.env.NEXUS_DEPENDENCY_HASH;
    else process.env.NEXUS_DEPENDENCY_HASH = previousDepHash;
    resetReleaseIdentityForTests();
  }
});

test('fallback release identity honors build/schema/dependency env overrides and uses canonical config hash', () => {
  const previousBuildSha = process.env.NEXUS_BUILD_SHA;
  const previousSchemaVersion = process.env.NEXUS_SCHEMA_VERSION;
  const previousSchemaHash = process.env.NEXUS_SCHEMA_HASH;
  const previousDepHash = process.env.NEXUS_DEPENDENCY_HASH;

  try {
    process.env.NEXUS_BUILD_SHA = commitId;
    process.env.NEXUS_SCHEMA_VERSION = schemaVersion;
    process.env.NEXUS_SCHEMA_HASH = schemaHash;
    process.env.NEXUS_DEPENDENCY_HASH = dependencyHash;

    // The config hash is intentionally derived from canonical defaults, not
    // from mutable runtime env.  Changing these must not affect the identity.
    process.env.NEXUS_LOCAL_USER_EMAIL = 'test@example.com';
    process.env.STAGEHAND_ENABLED = 'true';
    process.env.SKYVERN_ENABLED = 'true';
    process.env.HEADLESS = 'false';
    process.env.NEXUS_NORMAL_MODEL = 'some/other-model';
    process.env.NEXUS_VISION_MODEL = 'some/other-vision';
    process.env.NEXUS_DAILY_BUDGET_USD = '9.99';
    process.env.NEXUS_RUN_BUDGET_USD = '9.99';
    process.env.NEXUS_VISION_BUDGET_USD = '9.99';

    resetReleaseIdentityForTests();
    const identity = loadReleaseIdentity();
    assert.equal(identity.source, 'fallback');
    assert.equal(identity.buildSha, commitId);
    assert.equal(identity.schemaVersion, schemaVersion);
    assert.equal(identity.schemaHash, schemaHash);
    assert.equal(identity.dependencyHash, dependencyHash);

    const policyMaterial = [
      `mode=${process.env.NEXUS_DESKTOP_RUNTIME === 'true' ? 'desktop' : 'server'}`,
      'user=test@example.com',
      'browser.stagehandEnabled=true',
      'browser.stagehandOwned=false',
      'browser.skyvernEnabled=true',
      'browser.headless=false',
      'model.normal=some/other-model',
      'model.vision=some/other-vision',
      'budget.daily=9.99',
      'budget.mission=9.99',
      'budget.vision=9.99',
    ].join('\n') + '\n';
    const expectedRuntimePolicyHash = createHash('sha256').update(policyMaterial).digest('hex');
    assert.equal(identity.runtimePolicyHash, expectedRuntimePolicyHash);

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
    const expectedConfigHash = createHash('sha256').update(material).digest('hex');
    assert.equal(identity.configHash, expectedConfigHash);
  } finally {
    if (previousBuildSha === undefined) delete process.env.NEXUS_BUILD_SHA;
    else process.env.NEXUS_BUILD_SHA = previousBuildSha;
    if (previousSchemaVersion === undefined) delete process.env.NEXUS_SCHEMA_VERSION;
    else process.env.NEXUS_SCHEMA_VERSION = previousSchemaVersion;
    if (previousSchemaHash === undefined) delete process.env.NEXUS_SCHEMA_HASH;
    else process.env.NEXUS_SCHEMA_HASH = previousSchemaHash;
    if (previousDepHash === undefined) delete process.env.NEXUS_DEPENDENCY_HASH;
    else process.env.NEXUS_DEPENDENCY_HASH = previousDepHash;
    resetReleaseIdentityForTests();
  }
});

test('an invalid manifest is ignored and release identity falls back', () => {
  withManifest(
    JSON.stringify({
      releaseId: 'nexus-fake',
      commitId: 'fakefakefakefakefakefakefakefakefakefakefakefakefake',
      schemaVersion,
      schemaHash,
      configHash,
      dependencyHash,
    }),
    () => {
      resetReleaseIdentityForTests();
      const identity = loadReleaseIdentity();
      assert.notEqual(identity.releaseId, 'nexus-fake');
      assert.equal(identity.source, 'fallback');
    },
  );
});

test('packaged app root is resolved from bundle structure and reads embedded release manifest', () => {
  const previousRepo = process.env.NEXUS_REPO;
  const previousCwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-packaged-'));
  const appRoot = path.join(dir, 'Nexus.app');
  const resources = path.join(appRoot, 'Contents', 'Resources');
  const runtime = path.join(resources, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'Contents', 'Info.plist'), '<?xml version="1.0"?><plist/>');
  fs.writeFileSync(path.join(runtime, '.nexus-packaged-runtime'), 'NEXUS_PACKAGED_RUNTIME_V1\n');
  fs.writeFileSync(
    path.join(runtime, '.nexus-release-build'),
    [
      'NEXUS_RELEASE_ID=' + releaseId,
      'NEXUS_BUILD_SHA=' + commitId,
      'NEXUS_SCHEMA_VERSION=' + schemaVersion,
      'NEXUS_SCHEMA_HASH=' + schemaHash,
      'NEXUS_CONFIG_HASH=' + configHash,
      'NEXUS_RUNTIME_POLICY_HASH=' + runtimePolicyHash,
      'NEXUS_DEPENDENCY_HASH=' + dependencyHash,
    ].join('\n'),
  );

  try {
    process.env.NEXUS_REPO = runtime;
    process.chdir(runtime);
    resetReleaseIdentityForTests();
    const identity = loadReleaseIdentity();
    assert.equal(identity.source, 'manifest');
    assert.equal(identity.releaseId, releaseId);
    assert.equal(identity.configHash, configHash);
    assert.equal(identity.runtimePolicyHash, runtimePolicyHash);
  } finally {
    if (previousRepo === undefined) delete process.env.NEXUS_REPO;
    else process.env.NEXUS_REPO = previousRepo;
    process.chdir(previousCwd);
    resetReleaseIdentityForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime env does not affect the immutable config hash', () => {
  const previous = { ...process.env };
  try {
    delete process.env.NEXUS_RELEASE_MANIFEST_PATH;
    process.env.NEXUS_BUILD_SHA = commitId;
    process.env.NEXUS_SCHEMA_VERSION = schemaVersion;
    process.env.NEXUS_SCHEMA_HASH = schemaHash;
    process.env.NEXUS_DEPENDENCY_HASH = dependencyHash;

    const base = loadReleaseIdentity().configHash;

    process.env.STAGEHAND_ENABLED = 'true';
    process.env.SKYVERN_ENABLED = 'true';
    process.env.HEADLESS = 'false';
    process.env.NEXUS_DAILY_BUDGET_USD = '9.99';
    resetReleaseIdentityForTests();

    const changed = loadReleaseIdentity().configHash;
    assert.equal(base, changed, 'configHash must not change when runtime env changes');
    assert.notEqual(loadReleaseIdentity().runtimePolicyHash, runtimePolicyHash, 'runtimePolicyHash should reflect the new env');
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetReleaseIdentityForTests();
  }
});
