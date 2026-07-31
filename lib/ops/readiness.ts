import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { prisma } from '@/lib/db';
import { heartbeatState } from './heartbeats';
import { runtimeConfig } from '@/lib/runtime-config';

const MAX_DAILY_USD = 0.03;
const MAX_MISSION_USD = 0.01;
const MAX_VISION_USD = 0.005;
const MIN_FREE_DISK_BYTES = 512 * 1024 * 1024;

export type ReadinessCheck = Readonly<{
  name: string;
  ok: boolean;
  reason: string | null;
  details?: Record<string, unknown>;
}>;

export type ReadinessSnapshot = Readonly<{
  paused: boolean;
  draining: boolean;
  expected: {
    releaseId: string;
    buildSha: string;
    schemaVersion: string;
    schemaHash: string;
    configHash: string;
    dependencyHash: string;
    budgets: { dailyUsd: number; runUsd: number; visionUsd: number };
  };
  actualSchemaVersion: string | null;
  actualSchemaHash: string | null;
  heartbeats: Array<{
    service: string;
    status: string;
    buildSha: string | null;
    configHash: string | null;
    lastTickAt: Date;
    details: Record<string, unknown> | null;
  }>;
  queue: {
    queued: number;
    inFlight: number;
    stale: number;
    uncertainSubmissions: number;
  };
  externalRuns: {
    uncertain: number;
    stale: number;
  };
  browser: {
    activeLeases: number;
    expiredActiveLeases: number;
  };
  budget: {
    activeReservedUsd: number;
    expiredReservations: number;
  };
  backup: {
    verified: boolean;
    failureMarker: boolean;
    ageSeconds: number | null;
    rpoTargetSeconds: number;
    releaseId: string | null;
    buildSha: string | null;
    schemaVersion: string | null;
    schemaHash: string | null;
    configHash: string | null;
  };
  unresolvedDeadLetters: number;
  storage: {
    freeBytes: number;
  };
}>;

function isSha256(value: string) {
  return /^[a-f0-9]{64}$/i.test(value);
}

function isBuildId(value: string) {
  // Developer ID releases are tied to a Git commit. Dirty-tree,
  // assemble-only beta artifacts are deliberately non-distributable and use
  // the deterministic SHA-256 of their staged source tree instead.
  return /^[a-f0-9]{40}$/i.test(value) || /^assemble-[a-f0-9]{64}$/i.test(value);
}

export async function collectSchemaIdentity(): Promise<{
  version: string | null;
  hash: string | null;
}> {
  const migrationRows = await prisma.$queryRawUnsafe<Array<{ name: string; checksum: string | null }>>(
    'SELECT name, checksum FROM "_nexus_local_migrations" ORDER BY name ASC',
  );
  return {
    version: migrationRows.at(-1)?.name ?? null,
    hash: migrationRows.length > 0 && migrationRows.every((row) => isSha256(row.checksum ?? ''))
      ? createHash('sha256')
          .update(migrationRows.map((row) => `${row.name}:${row.checksum}\n`).join(''))
          .digest('hex')
      : null,
  };
}

function heartbeatDetails(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function evaluateReadiness(snapshot: ReadinessSnapshot, now = Date.now()): {
  ready: boolean;
  checks: ReadinessCheck[];
} {
  const checks: ReadinessCheck[] = [];
  const add = (name: string, ok: boolean, reason: string | null, details?: Record<string, unknown>) => {
    checks.push({ name, ok, reason: ok ? null : reason, ...(details ? { details } : {}) });
  };

  add('kill_switch', !snapshot.paused && !snapshot.draining,
    snapshot.paused ? 'RUNTIME_PAUSED' : 'RUNTIME_DRAINING');
  add(
    'release_identity',
    isBuildId(snapshot.expected.buildSha)
      && /^\d{3}_.+\.sql$/.test(snapshot.expected.schemaVersion)
      && isSha256(snapshot.expected.schemaHash)
      && isSha256(snapshot.expected.configHash)
      && isSha256(snapshot.expected.dependencyHash)
      && snapshot.expected.releaseId.includes(snapshot.expected.buildSha)
      && snapshot.expected.releaseId.includes(snapshot.expected.schemaVersion),
    'RELEASE_IDENTITY_INCOMPLETE',
  );
  add(
    'schema',
    snapshot.actualSchemaVersion === snapshot.expected.schemaVersion
      && snapshot.actualSchemaHash === snapshot.expected.schemaHash,
    'SCHEMA_VERSION_MISMATCH',
    {
      expectedVersion: snapshot.expected.schemaVersion,
      actualVersion: snapshot.actualSchemaVersion,
      expectedHash: snapshot.expected.schemaHash,
      actualHash: snapshot.actualSchemaHash,
    },
  );

  const latest = new Map<string, ReadinessSnapshot['heartbeats'][number]>();
  for (const heartbeat of snapshot.heartbeats) {
    if (!latest.has(heartbeat.service)) latest.set(heartbeat.service, heartbeat);
  }
  for (const service of ['api', 'worker', 'telegram']) {
    const heartbeat = latest.get(service);
    const state = heartbeat ? heartbeatState(heartbeat.lastTickAt, heartbeat.status, now) : null;
    const details = heartbeat?.details;
    const expectedPausedWorker = Boolean(
      service === 'worker'
      && snapshot.paused
      && state?.fresh
      && state.effectiveStatus === 'DEGRADED'
      && details?.runtimeGate === 'PAUSED'
    );
    const matches = Boolean(
      heartbeat
      && state?.fresh
      && (state.effectiveStatus === 'HEALTHY' || expectedPausedWorker)
      && heartbeat.buildSha === snapshot.expected.buildSha
      && heartbeat.configHash === snapshot.expected.configHash
      && details?.releaseId === snapshot.expected.releaseId
      && details?.schemaVersion === snapshot.expected.schemaVersion
      && details?.schemaHash === snapshot.expected.schemaHash
      && details?.dependencyHash === snapshot.expected.dependencyHash,
    );
    add(
      `${service}_heartbeat`,
      matches,
      !heartbeat ? `${service.toUpperCase()}_HEARTBEAT_MISSING`
        : !state?.fresh ? `${service.toUpperCase()}_HEARTBEAT_STALE`
          : state.effectiveStatus !== 'HEALTHY' ? `${service.toUpperCase()}_NOT_HEALTHY`
            : `${service.toUpperCase()}_RELEASE_MISMATCH`,
      heartbeat ? { status: state?.effectiveStatus, ageMs: state?.ageMs } : undefined,
    );
  }

  const worker = latest.get('worker');
  add(
    'browser_engine',
    snapshot.browser.activeLeases <= 1
      && snapshot.browser.expiredActiveLeases === 0
      && worker?.details?.browserExecutableReady === true,
    'BROWSER_ENGINE_NOT_READY',
    snapshot.browser,
  );
  add(
    'queue',
    snapshot.queue.stale === 0 && snapshot.queue.uncertainSubmissions === 0,
    snapshot.queue.uncertainSubmissions > 0 ? 'UNCERTAIN_SUBMISSION_REQUIRES_OPERATOR' : 'STALE_QUEUE_WORK_REQUIRES_RECOVERY',
    snapshot.queue,
  );
  add(
    'external_runs',
    snapshot.externalRuns.uncertain === 0 && snapshot.externalRuns.stale === 0,
    snapshot.externalRuns.uncertain > 0 ? 'UNKNOWN_EXTERNAL_STATE_REQUIRES_OPERATOR' : 'STALE_EXTERNAL_RUN',
    snapshot.externalRuns,
  );

  const configuredBudget = snapshot.expected.budgets;
  const budgetCapsValid = configuredBudget.dailyUsd > 0
    && configuredBudget.dailyUsd <= MAX_DAILY_USD
    && configuredBudget.runUsd > 0
    && configuredBudget.runUsd <= MAX_MISSION_USD
    && configuredBudget.visionUsd > 0
    && configuredBudget.visionUsd <= MAX_VISION_USD;
  add(
    'budget',
    budgetCapsValid
      && snapshot.budget.expiredReservations === 0
      && snapshot.budget.activeReservedUsd <= configuredBudget.dailyUsd + Number.EPSILON,
    !budgetCapsValid ? 'BUDGET_CAP_CONFIGURATION_UNSAFE'
      : snapshot.budget.expiredReservations > 0 ? 'EXPIRED_BUDGET_RESERVATION'
        : 'ACTIVE_RESERVATIONS_EXCEED_DAILY_CAP',
    { ...snapshot.budget, ...configuredBudget },
  );
  add(
    'dead_letters',
    snapshot.unresolvedDeadLetters === 0,
    'UNRESOLVED_DEAD_LETTERS_REQUIRE_OPERATOR',
    { count: snapshot.unresolvedDeadLetters },
  );
  const backupAgeValid = snapshot.backup.ageSeconds != null
    && snapshot.backup.ageSeconds >= 0
    && snapshot.backup.ageSeconds <= snapshot.backup.rpoTargetSeconds;
  const backupIdentityMatches = snapshot.backup.releaseId === snapshot.expected.releaseId
    && snapshot.backup.buildSha === snapshot.expected.buildSha
    && snapshot.backup.schemaVersion === snapshot.expected.schemaVersion
    && snapshot.backup.schemaHash === snapshot.expected.schemaHash
    && snapshot.backup.configHash === snapshot.expected.configHash;
  add(
    'backup',
    snapshot.backup.verified
      && !snapshot.backup.failureMarker
      && backupAgeValid
      && backupIdentityMatches,
    snapshot.backup.failureMarker ? 'LAST_BACKUP_FAILED'
      : !snapshot.backup.verified ? 'VERIFIED_BACKUP_MISSING'
        : !backupAgeValid ? 'BACKUP_RPO_EXCEEDED'
          : 'BACKUP_RELEASE_MISMATCH',
    snapshot.backup,
  );
  add(
    'storage',
    snapshot.storage.freeBytes >= MIN_FREE_DISK_BYTES,
    'INSUFFICIENT_DISK_SPACE',
    { ...snapshot.storage, requiredBytes: MIN_FREE_DISK_BYTES },
  );

  // The kill switch deliberately stops execution, not the control plane. Keep
  // it visible as a failed automation check while allowing the desktop UI,
  // profile editor and operator diagnostics to be ready.
  const nonBlockingWhilePaused = new Set([
    'kill_switch',
    ...(snapshot.paused ? ['worker_heartbeat', 'telegram_heartbeat', 'browser_engine'] : []),
  ]);
  return {
    ready: checks.filter((check) => !nonBlockingWhilePaused.has(check.name)).every((check) => check.ok),
    checks,
  };
}

export async function collectReadinessSnapshot(userId: string): Promise<ReadinessSnapshot> {
  const config = runtimeConfig();
  const now = new Date();
  const staleHeartbeat = new Date(now.getTime() - 45_000);
  const stateDir = process.env.NEXUS_STATE_DIR || path.join(os.homedir(), '.nexus-data');
  let freeBytes = 0;
  try {
    const stats = fs.statfsSync(stateDir);
    freeBytes = Number(stats.bavail) * Number(stats.bsize);
  } catch {
    freeBytes = 0;
  }
  const backup = collectBackupReadiness(stateDir, now.getTime());

  const [
    schemaIdentity,
    heartbeats,
    queued,
    inFlight,
    staleTasks,
    uncertainSubmissions,
    uncertainExternalRuns,
    staleExternalRuns,
    activeLeases,
    expiredActiveLeases,
    activeBudget,
    expiredReservations,
    unresolvedDeadLetters,
  ] = await Promise.all([
    collectSchemaIdentity(),
    prisma.serviceHeartbeat.findMany({
      where: { user_id: userId },
      orderBy: { last_tick_at: 'desc' },
      select: {
        service: true,
        status: true,
        build_sha: true,
        config_hash: true,
        last_tick_at: true,
        details: true,
      },
    }),
    prisma.applyTask.count({ where: { user_id: userId, status: 'QUEUED' } }),
    prisma.applyTask.count({
      where: { user_id: userId, status: { in: ['PREPARING', 'BROWSER_RUNNING'] } },
    }),
    prisma.applyTask.count({
      where: {
        user_id: userId,
        status: { in: ['PREPARING', 'BROWSER_RUNNING'] },
        OR: [
          { lease_until: { lt: now } },
          { phase_deadline_at: { lt: now } },
          { lease_until: null, updated_at: { lt: staleHeartbeat } },
        ],
      },
    }),
    prisma.applyTask.count({
      where: { user_id: userId, status: { in: ['SUBMIT_UNVERIFIED', 'POSSIBLY_COMMITTED', 'UNKNOWN_EXTERNAL_STATE'] } },
    }),
    prisma.externalAgentRun.count({
      where: { user_id: userId, status: { in: ['CREATE_UNCERTAIN', 'UNKNOWN_EXTERNAL_STATE'] } },
    }),
    prisma.externalAgentRun.count({
      where: {
        user_id: userId,
        status: { in: ['PENDING', 'STARTING', 'RUNNING'] },
        OR: [
          { deadline_at: { lt: now } },
          { heartbeat_at: { lt: staleHeartbeat } },
          { heartbeat_at: null, created_at: { lt: staleHeartbeat } },
        ],
      },
    }),
    prisma.browserLease.count({ where: { user_id: userId, status: 'ACTIVE', lease_until: { gte: now } } }),
    prisma.browserLease.count({ where: { user_id: userId, status: 'ACTIVE', lease_until: { lt: now } } }),
    prisma.budgetReservation.aggregate({
      where: { user_id: userId, status: 'RESERVED', expires_at: { gte: now } },
      _sum: { max_usd: true },
    }),
    prisma.budgetReservation.count({
      where: { user_id: userId, status: 'RESERVED', expires_at: { lt: now } },
    }),
    prisma.deadLetter.count({ where: { user_id: userId, resolved_at: null } }),
  ]);

  return {
    paused: fs.existsSync(path.join(stateDir, 'paused')),
    draining: fs.existsSync(path.join(stateDir, 'draining')),
    expected: {
      releaseId: config.releaseId,
      buildSha: config.buildSha,
      schemaVersion: config.schemaVersion,
      schemaHash: config.schemaHash,
      configHash: config.configHash,
      dependencyHash: config.dependencyHash,
      budgets: config.budgets,
    },
    actualSchemaVersion: schemaIdentity.version,
    actualSchemaHash: schemaIdentity.hash,
    heartbeats: heartbeats.map((heartbeat) => ({
      service: heartbeat.service,
      status: heartbeat.status,
      buildSha: heartbeat.build_sha,
      configHash: heartbeat.config_hash,
      lastTickAt: heartbeat.last_tick_at,
      details: heartbeatDetails(heartbeat.details),
    })),
    queue: { queued, inFlight, stale: staleTasks, uncertainSubmissions },
    externalRuns: { uncertain: uncertainExternalRuns, stale: staleExternalRuns },
    browser: { activeLeases, expiredActiveLeases },
    budget: {
      activeReservedUsd: activeBudget._sum.max_usd ?? 0,
      expiredReservations,
    },
    backup,
    unresolvedDeadLetters,
    storage: { freeBytes },
  };
}

function collectBackupReadiness(stateDir: string, now: number): ReadinessSnapshot['backup'] {
  const fallback: ReadinessSnapshot['backup'] = {
    verified: false,
    failureMarker: fs.existsSync(path.join(stateDir, 'backup.failed')),
    ageSeconds: null,
    rpoTargetSeconds: 14_400,
    releaseId: null,
    buildSha: null,
    schemaVersion: null,
    schemaHash: null,
    configHash: null,
  };
  const directory = path.join(stateDir, 'backups/sqlite');
  try {
    const manifests = fs.readdirSync(directory)
      .filter((name) => /^nexus-v3-.+\.db\.manifest\.json$/.test(name))
      .map((name) => ({
        name,
        modifiedAt: fs.statSync(path.join(directory, name)).mtimeMs,
      }))
      .sort((left, right) => right.modifiedAt - left.modifiedAt);
    const manifestName = manifests[0]?.name;
    if (!manifestName) return fallback;
    const manifestPath = path.join(directory, manifestName);
    const value = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    const database = typeof value.database === 'string' ? value.database : '';
    const sha256 = typeof value.sha256 === 'string' ? value.sha256 : '';
    const createdAt = typeof value.createdAt === 'string' ? Date.parse(value.createdAt) : Number.NaN;
    const restoreDrillAt = typeof value.restoreDrillAt === 'string'
      ? Date.parse(value.restoreDrillAt)
      : Number.NaN;
    const rpoTargetSeconds = typeof value.rpoTargetSeconds === 'number'
      && Number.isInteger(value.rpoTargetSeconds)
      && value.rpoTargetSeconds > 0
      ? value.rpoTargetSeconds
      : 14_400;
    const databasePath = path.join(directory, database);
    const checksumPath = `${databasePath}.sha256`;
    const checksumLine = fs.existsSync(checksumPath)
      ? fs.readFileSync(checksumPath, 'utf8').trim()
      : '';
    const identity = {
      releaseId: typeof value.releaseId === 'string' ? value.releaseId : null,
      buildSha: typeof value.commitId === 'string' ? value.commitId : null,
      schemaVersion: typeof value.schemaVersion === 'string' ? value.schemaVersion : null,
      schemaHash: typeof value.schemaHash === 'string' ? value.schemaHash : null,
      configHash: typeof value.configHash === 'string' ? value.configHash : null,
    };
    return {
      verified: value.formatVersion === 2
        && path.basename(database) === database
        && /^nexus-v3-.+\.db$/.test(database)
        && isSha256(sha256)
        && fs.existsSync(databasePath)
        && checksumLine === `${sha256}  ${database}`
        && Number.isFinite(createdAt)
        && Number.isFinite(restoreDrillAt)
        && typeof value.restoreDrillRtoSeconds === 'number'
        && value.restoreDrillRtoSeconds >= 0
        && isBuildId(identity.buildSha ?? '')
        && isSha256(identity.schemaHash ?? '')
        && isSha256(identity.configHash ?? ''),
      failureMarker: fallback.failureMarker,
      ageSeconds: Number.isFinite(createdAt) ? Math.floor((now - createdAt) / 1_000) : null,
      rpoTargetSeconds,
      ...identity,
    };
  } catch {
    return fallback;
  }
}
