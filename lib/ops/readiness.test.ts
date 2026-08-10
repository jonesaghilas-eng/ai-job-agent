import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateReadiness, type ReadinessSnapshot } from './readiness';

const now = Date.parse('2026-07-17T12:00:00.000Z');
const hash = 'a'.repeat(64);

function healthySnapshot(): ReadinessSnapshot {
  const commitId = 'abcdef0123456789abcdef0123456789abcdef01';
  const identity = {
    releaseId: `nexus-0.1.0-${commitId}-015_test.sql`,
    buildSha: commitId,
    schemaVersion: '015_test.sql',
    schemaHash: 'c'.repeat(64),
    configHash: hash,
    dependencyHash: 'b'.repeat(64),
    budgets: { dailyUsd: 0.03, runUsd: 0.01, visionUsd: 0.005 },
  };
  return {
    paused: false,
    draining: false,
    expected: identity,
    actualSchemaVersion: identity.schemaVersion,
    actualSchemaHash: identity.schemaHash,
    heartbeats: ['api', 'worker', 'telegram'].map((service) => ({
      service,
      status: 'HEALTHY',
      buildSha: identity.buildSha,
      configHash: identity.configHash,
      lastTickAt: new Date(now - 1_000),
      details: {
        releaseId: identity.releaseId,
        schemaVersion: identity.schemaVersion,
        schemaHash: identity.schemaHash,
        dependencyHash: identity.dependencyHash,
        ...(service === 'worker' ? { browserExecutableReady: true } : {}),
      },
    })),
    queue: { queued: 2, inFlight: 0, stale: 0, uncertainSubmissions: 0 },
    externalRuns: { uncertain: 0, stale: 0 },
    browser: { activeLeases: 0, expiredActiveLeases: 0 },
    budget: { activeReservedUsd: 0.005, expiredReservations: 0 },
    backup: {
      verified: true,
      failureMarker: false,
      ageSeconds: 60,
      rpoTargetSeconds: 14_400,
      releaseId: identity.releaseId,
      buildSha: identity.buildSha,
      schemaVersion: identity.schemaVersion,
      schemaHash: identity.schemaHash,
      configHash: identity.configHash,
    },
    unresolvedDeadLetters: 0,
    storage: { freeBytes: 10 * 1024 * 1024 * 1024 },
  };
}

test('readiness requires one matching release identity across every service', () => {
  const result = evaluateReadiness(healthySnapshot(), now);
  assert.equal(result.ready, true);
  assert.ok(result.checks.every((check) => check.ok));

  const mismatched = healthySnapshot();
  mismatched.heartbeats[1].details!.schemaVersion = '014_old.sql';
  const blocked = evaluateReadiness(mismatched, now);
  assert.equal(blocked.ready, false);
  assert.equal(blocked.checks.find((check) => check.name === 'worker_heartbeat')?.ok, false);
});

test('readiness accepts only deterministic assemble-only source identities for beta artifacts', () => {
  const healthy = healthySnapshot();
  const buildSha = `assemble-${'d'.repeat(64)}`;
  const releaseId = `nexus-0.1.0-${buildSha}-${healthy.expected.schemaVersion}`;
  const assembleSnapshot: ReadinessSnapshot = {
    ...healthy,
    expected: { ...healthy.expected, buildSha, releaseId },
    heartbeats: healthy.heartbeats.map((heartbeat) => ({
      ...heartbeat,
      buildSha,
      details: { ...heartbeat.details!, releaseId },
    })),
    backup: { ...healthy.backup, buildSha, releaseId },
  };

  assert.equal(evaluateReadiness(assembleSnapshot, now).ready, true);

  const unsafe = {
    ...assembleSnapshot,
    expected: { ...assembleSnapshot.expected, buildSha: 'assemble-local' },
  };
  assert.equal(
    evaluateReadiness(unsafe, now).checks.find((check) => check.name === 'release_identity')?.ok,
    false,
  );
});

test('readiness fails closed for pause, uncertain work, stale leases, budgets, and dead letters', () => {
  const healthy = healthySnapshot();
  const snapshot: ReadinessSnapshot = {
    ...healthy,
    paused: true,
    queue: { ...healthy.queue, uncertainSubmissions: 1 },
    externalRuns: { ...healthy.externalRuns, uncertain: 1 },
    browser: { ...healthy.browser, expiredActiveLeases: 1 },
    budget: { ...healthy.budget, activeReservedUsd: 0.031 },
    backup: { ...healthy.backup, failureMarker: true },
    unresolvedDeadLetters: 1,
    storage: { freeBytes: 1 },
  };

  const result = evaluateReadiness(snapshot, now);
  assert.equal(result.ready, false);
  for (const name of ['kill_switch', 'queue', 'external_runs', 'browser_engine', 'budget', 'dead_letters', 'backup', 'storage']) {
    assert.equal(result.checks.find((check) => check.name === name)?.ok, false, name);
  }
});

test('pause keeps the control plane ready while the worker reports an expected execution stop', () => {
  const healthy = healthySnapshot();
  const snapshot: ReadinessSnapshot = {
    ...healthy,
    paused: true,
    heartbeats: healthy.heartbeats.map((heartbeat) => heartbeat.service === 'worker'
      ? { ...heartbeat, status: 'DEGRADED', details: { ...heartbeat.details!, runtimeGate: 'PAUSED' } }
      : heartbeat),
  };
  const result = evaluateReadiness(snapshot, now);
  assert.equal(result.ready, true);
  assert.equal(result.checks.find((check) => check.name === 'kill_switch')?.ok, false);
  assert.equal(result.checks.find((check) => check.name === 'worker_heartbeat')?.ok, true);
});

test('pause keeps the control plane ready when execution-plane heartbeats stop', () => {
  const healthy = healthySnapshot();
  const snapshot: ReadinessSnapshot = {
    ...healthy,
    paused: true,
    heartbeats: healthy.heartbeats.filter((heartbeat) => heartbeat.service === 'api'),
  };
  const result = evaluateReadiness(snapshot, now);
  assert.equal(result.ready, true);
  assert.equal(result.checks.find((check) => check.name === 'worker_heartbeat')?.ok, false);
  assert.equal(result.checks.find((check) => check.name === 'telegram_heartbeat')?.ok, false);
});

test('zero budgets mean disabled and stale heartbeats are not healthy', () => {
  const healthy = healthySnapshot();
  const snapshot: ReadinessSnapshot = {
    ...healthy,
    expected: {
      ...healthy.expected,
      budgets: { ...healthy.expected.budgets, dailyUsd: 0 },
    },
    heartbeats: healthy.heartbeats.map((heartbeat, index) => index === 2
      ? { ...heartbeat, lastTickAt: new Date(now - 46_000) }
      : heartbeat),
  };
  const result = evaluateReadiness(snapshot, now);
  assert.equal(result.ready, false);
  assert.equal(result.checks.find((check) => check.name === 'budget')?.reason, 'BUDGET_CAP_CONFIGURATION_UNSAFE');
  assert.equal(result.checks.find((check) => check.name === 'telegram_heartbeat')?.reason, 'TELEGRAM_HEARTBEAT_STALE');
});

test('readiness fails closed when the verified recovery point exceeds its RPO', () => {
  const healthy = healthySnapshot();
  const result = evaluateReadiness({
    ...healthy,
    backup: { ...healthy.backup, ageSeconds: 14_401 },
  }, now);
  assert.equal(result.ready, false);
  assert.equal(result.checks.find((check) => check.name === 'backup')?.reason, 'BACKUP_RPO_EXCEEDED');
});

test('readiness reports backup identity mismatch against the release manifest', () => {
  const healthy = healthySnapshot();
  const oldRelease = 'nexus-0.1.0-1111111111111111111111111111111111111111-014_old.sql';
  const mismatched = {
    ...healthy,
    backup: { ...healthy.backup, releaseId: oldRelease, buildSha: '1111111111111111111111111111111111111111' },
  };
  const result = evaluateReadiness(mismatched, now);
  assert.equal(result.ready, false);
  const backupCheck = result.checks.find((check) => check.name === 'backup');
  assert.equal(backupCheck?.ok, false);
  assert.equal(backupCheck?.reason, 'BACKUP_RELEASE_MISMATCH');
});

test('readiness accepts a backup from a rollback release when it matches the active manifest', () => {
  const commitId = 'fedcba9876543210fedcba9876543210fedcba98';
  const schemaVersion = '015_test.sql';
  const hash = 'a'.repeat(64);
  const identity = {
    releaseId: `nexus-0.1.0-${commitId}-${schemaVersion}`,
    buildSha: commitId,
    schemaVersion,
    schemaHash: hash,
    configHash: hash,
    dependencyHash: hash,
    budgets: { dailyUsd: 0.03, runUsd: 0.01, visionUsd: 0.005 },
  };
  const rollback = {
    ...healthySnapshot(),
    expected: identity,
    heartbeats: healthySnapshot().heartbeats.map((heartbeat) => ({
      ...heartbeat,
      buildSha: identity.buildSha,
      configHash: identity.configHash,
      details: {
        ...heartbeat.details,
        releaseId: identity.releaseId,
        schemaVersion: identity.schemaVersion,
        schemaHash: identity.schemaHash,
        dependencyHash: identity.dependencyHash,
      },
    })),
    backup: {
      ...healthySnapshot().backup,
      ...identity,
    },
    actualSchemaVersion: identity.schemaVersion,
    actualSchemaHash: identity.schemaHash,
  };
  const result = evaluateReadiness(rollback, now);
  assert.equal(result.ready, true);
  assert.equal(result.checks.find((check) => check.name === 'backup')?.ok, true);
});
