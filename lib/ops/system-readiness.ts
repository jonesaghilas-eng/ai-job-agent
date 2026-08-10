import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCb, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { prisma } from '@/lib/db';
import { runAsOperator, runWithTenant } from '@/lib/tenant';
import { runtimeConfig } from '@/lib/runtime-config';
import { isGlobalPauseActive as isGlobalPauseActiveImpl } from '@/lib/runtime-pause';
export const isGlobalPauseActive = isGlobalPauseActiveImpl;
import { logger } from '@/lib/logger';
import type { ReadinessCheck } from './readiness';

const execFile = promisify(execFileCb);

const MIN_FAIL_DISK_MB = 3000;
const MIN_WARN_DISK_MB = 5000;

function getStateDir(): string {
  return process.env.NEXUS_STATE_DIR ?? path.join(/*turbopackIgnore: true*/ os.homedir(), '.nexus-data');
}

function getRepoRoot(): string {
  if (process.env.NEXUS_REPO) return process.env.NEXUS_REPO;
  // In a packaged standalone server the script path is .../.next-local/standalone.
  // Resolve from this module's directory so the file tracer can scope the repo
  // root instead of treating process.cwd() as an unbounded filesystem operation.
  const here = path.resolve(import.meta.dirname, '..', '..');
  if (fs.existsSync(path.join(here, 'package.json'))) return here;
  const cwd = process.cwd();
  if (path.basename(cwd) === 'standalone') {
    const maybe = path.resolve(cwd, '..', '..');
    if (fs.existsSync(path.join(maybe, 'package.json'))) return maybe;
  }
  return path.resolve(/*turbopackIgnore: true*/ cwd);
}

export interface SingletonStatus {
  ok: boolean;
  pid: number | null;
  alive: boolean;
  releaseId: string | null;
  buildSha: string | null;
  nonce: string | null;
  startedAt: string | null;
  children: Array<{ name: string; pid: number; alive: boolean }>;
  reason: string | null;
}

export function collectSingletonStatus(
  expectedReleaseId?: string,
): SingletonStatus {
  const stateDir = getStateDir();
  const lockDir = path.join(stateDir, 'desktop-supervisor.lock');
  const fallback: SingletonStatus = {
    ok: false,
    pid: null,
    alive: false,
    releaseId: null,
    buildSha: null,
    nonce: null,
    startedAt: null,
    children: [],
    reason: 'SUPERVISOR_LOCK_MISSING',
  };

  if (!fs.existsSync(lockDir)) {
    return fallback;
  }

  const read = (name: string): string | null => {
    try {
      return fs.readFileSync(path.join(lockDir, name), 'utf8').trim();
    } catch {
      return null;
    }
  };

  const pidRaw = read('pid');
  const releaseId = read('releaseId');
  const buildSha = read('buildSha');
  const nonce = read('nonce');
  const startedAt = read('startedAt');
  const pid = pidRaw ? Number(pidRaw) : null;
  const config = runtimeConfig();

  let alive = false;
  let command: string | null = null;
  if (pid && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      alive = true;
      try {
        command = execFileSync('ps', [
          '-p',
          String(pid),
          '-o',
          'command=',
        ], { encoding: 'utf8' }).trim();
      } catch {
        command = null;
      }
    } catch {
      alive = false;
    }
  }

  const children: SingletonStatus['children'] = [];
  const childrenPath = path.join(lockDir, 'children');
  if (fs.existsSync(childrenPath)) {
    try {
      const raw = fs.readFileSync(childrenPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const [name, cpidRaw] = line.split(':');
        const cpid = cpidRaw ? Number(cpidRaw) : NaN;
        if (!name || !Number.isInteger(cpid) || cpid <= 0) continue;
        let childAlive = false;
        try {
          process.kill(cpid, 0);
          childAlive = true;
        } catch {
          childAlive = false;
        }
        children.push({ name, pid: cpid, alive: childAlive });
      }
    } catch {
      // ignore
    }
  }

  const expected = expectedReleaseId ?? config.releaseId;
  const reason =
    !pid ? 'SUPERVISOR_PID_MISSING'
      : !alive ? 'SUPERVISOR_NOT_ALIVE'
        : !command || !command.includes('nexus-desktop-service.sh') ? 'SUPERVISOR_COMMAND_MISMATCH'
          : !releaseId ? 'SUPERVISOR_RELEASE_MISSING'
            : releaseId !== expected ? 'SUPERVISOR_RELEASE_MISMATCH'
              : null;

  return {
    ok: alive && Boolean(command?.includes('nexus-desktop-service.sh')) && releaseId === expected,
    pid,
    alive,
    releaseId,
    buildSha,
    nonce,
    startedAt,
    children,
    reason,
  };
}

// Worker import is expensive; cache the result for a short time so readiness
// polling does not repeatedly spawn child processes.
let workerImportCache: { at: number; check: ReadinessCheck } | null = null;
const WORKER_IMPORT_CACHE_MS = 60_000;

export async function checkWorkerImport(repoRoot?: string): Promise<ReadinessCheck> {
  const now = Date.now();
  if (workerImportCache && now - workerImportCache.at < WORKER_IMPORT_CACHE_MS) {
    return workerImportCache.check;
  }

  const repo = repoRoot ?? getRepoRoot();
  const tsxLoader = path.join(repo, 'worker', 'node_modules', 'tsx', 'dist', 'loader.mjs');
  const tsxPreflight = path.join(repo, 'worker', 'node_modules', 'tsx', 'dist', 'preflight.cjs');
  const workerModule = path.join(repo, 'worker', 'src', 'modules', 'health.ts');

  let ok = false;
  let detail: string | null = null;

  if (!fs.existsSync(tsxLoader) || !fs.existsSync(workerModule)) {
    detail = 'WORKER_MODULE_MISSING';
  } else {
    try {
      const { stderr } = await execFile(
        process.execPath,
        [
          '--require',
          tsxPreflight,
          '--import',
          tsxLoader,
          '-e',
          `import('${workerModule.replace(/'/g, "\\'")}').then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); })`,
        ],
        { timeout: 30_000, env: { ...process.env, NEXUS_REPO: repo } },
      );
      if (stderr) {
        detail = stderr.split('\n')[0]?.slice(0, 200) ?? 'WORKER_IMPORT_STDERR';
      } else {
        ok = true;
      }
    } catch (err) {
      const message =
        err && typeof err === 'object' && 'stderr' in err
          ? (err as { stderr?: string }).stderr
          : String(err);
      detail = message ? message.split('\n')[0]?.slice(0, 200) : 'WORKER_IMPORT_FAILED';
    }
  }

  const check: ReadinessCheck = {
    name: 'worker_import',
    ok,
    reason: ok ? null : (detail ?? 'WORKER_IMPORT_FAILED'),
    details: { repo, module: workerModule },
  };
  workerImportCache = { at: now, check };
  return check;
}

function freeMbFromDfH(target = '/'): number {
  try {
    const output = execFileSync('df', ['-H', target], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
    const line = output.trim().split(/\r?\n/)[1];
    if (!line) return 0;
    const raw = line.split(/\s+/)[3] ?? '';
    const val = Number(raw.replace(/[^0-9.]/g, ''));
    const unit = raw.replace(/[0-9.]/g, '');
    switch (unit) {
      case 'T': return Math.round(val * 1000 * 1000);
      case 'G': return Math.round(val * 1000);
      case 'M': return Math.round(val);
      case 'K': return Math.round(val / 1000);
      default: return Math.round(val);
    }
  } catch {
    return 0;
  }
}

export function collectDiskMargin(stateDir?: string): ReadinessCheck {
  const freeMb = freeMbFromDfH(stateDir);
  const ok = freeMb >= MIN_FAIL_DISK_MB;
  const warn = freeMb >= MIN_WARN_DISK_MB;
  return {
    name: 'disk_margin',
    ok,
    reason: ok
      ? (warn ? null : 'DISK_BELOW_WARN_MARGIN')
      : 'INSUFFICIENT_DISK_MARGIN',
    details: {
      freeMb,
      freeGb: Math.round((freeMb / 1000) * 100) / 100,
      warnMb: MIN_WARN_DISK_MB,
      failMb: MIN_FAIL_DISK_MB,
    },
  };
}

export async function collectIntegrationHealth(userId: string): Promise<ReadinessCheck> {
  return runWithTenant(userId, async () => {
    const [gmailConnection, telegramConnection, telegramBinding] = await Promise.all([
      prisma.integrationConnection.findFirst({
        where: { user_id: userId, kind: 'GMAIL' },
        orderBy: { updated_at: 'desc' },
      }),
      prisma.integrationConnection.findFirst({
        where: { user_id: userId, kind: 'TELEGRAM' },
        orderBy: { updated_at: 'desc' },
      }),
      prisma.telegramBinding.findFirst({ where: { user_id: userId, status: 'ACTIVE' } }),
    ]);

    const gmailActive = Boolean(
      gmailConnection && gmailConnection.status === 'HEALTHY',
    );
    const telegramActive = Boolean(
      telegramConnection && telegramConnection.status === 'HEALTHY' && telegramBinding,
    );

    // Integrations are optional until the user configures them. Once configured,
    // they must report HEALTHY to be considered safe.
    const configured = gmailActive || telegramActive;
    const ok = !configured || (gmailActive && telegramActive);

    return {
      name: 'integration_health',
      ok,
      reason: ok
        ? null
        : 'INTEGRATION_NOT_HEALTHY',
      details: {
        gmailConfigured: Boolean(gmailConnection),
        gmailHealthy: gmailActive,
        telegramConfigured: Boolean(telegramConnection),
        telegramHealthy: telegramActive,
        telegramBound: Boolean(telegramBinding),
      },
    };
  });
}

export interface AutomationHealth {
  ready: boolean;
  paused: boolean;
  reason: string | null;
  worker: { ok: boolean; status: string | null; reason: string | null };
  telegram: { ok: boolean; status: string | null; reason: string | null };
  gmail: { ok: boolean; configured: boolean; healthy: boolean; reason: string | null };
  budget: { ok: boolean; reason: string | null };
  browserEngine: { ok: boolean; ready: boolean; reason: string | null };
}

export async function collectAutomationHealth(): Promise<AutomationHealth> {
  const paused = isGlobalPauseActive();

  let user: { id: string } | null = null;
  try {
    user = await runAsOperator(() =>
      prisma.user.findFirst({
        where: { is_quarantined: false },
        orderBy: { created_at: 'asc' },
        select: { id: true },
      }),
    );
  } catch (e) {
    logger.error('collectAutomationHealth user lookup failed:', { error: e instanceof Error ? e.message : String(e) });
  }

  if (!user) {
    return {
      ready: false,
      paused,
      reason: 'NO_USER',
      worker: { ok: false, status: null, reason: 'NO_USER' },
      telegram: { ok: false, status: null, reason: 'NO_USER' },
      gmail: { ok: false, configured: false, healthy: false, reason: 'NO_USER' },
      budget: { ok: false, reason: 'NO_USER' },
      browserEngine: { ok: false, ready: false, reason: 'NO_USER' },
    };
  }

  if (paused) {
    return {
      ready: false,
      paused: true,
      reason: 'PAUSED',
      worker: { ok: false, status: null, reason: 'PAUSED' },
      telegram: { ok: false, status: null, reason: 'PAUSED' },
      gmail: { ok: false, configured: false, healthy: false, reason: 'PAUSED' },
      budget: { ok: false, reason: 'PAUSED' },
      browserEngine: { ok: false, ready: false, reason: 'PAUSED' },
    };
  }

  const freshHeartbeat = (service: string) =>
    runWithTenant(user!.id, async () => {
      const row = await prisma.serviceHeartbeat.findFirst({
        where: { user_id: user!.id, service },
        orderBy: { last_tick_at: 'desc' },
        select: { status: true, last_tick_at: true, details: true },
      });
      if (!row) return null;
      const ageMs = Date.now() - row.last_tick_at.getTime();
      const fresh = ageMs <= 45_000;
      return { status: row.status, fresh, ageMs, details: row.details as Record<string, unknown> | null };
    });

  const [worker, telegram, gmailIntegration, budgetState, browserState] = await Promise.all([
    freshHeartbeat('worker'),
    freshHeartbeat('telegram'),
    collectIntegrationHealth(user.id),
    runWithTenant(user.id, () =>
      prisma.budgetReservation.aggregate({
        where: { user_id: user!.id, status: 'RESERVED', expires_at: { gte: new Date() } },
        _sum: { max_usd: true },
      }),
    ),
    runWithTenant(user.id, () =>
      prisma.browserLease.count({ where: { user_id: user!.id, status: 'ACTIVE' } }),
    ),
  ]);

  const config = runtimeConfig();
  const dailyBudget = config.budgets.dailyUsd;
  const activeReserved = budgetState._sum.max_usd ?? 0;

  const workerOk = worker?.fresh === true && worker.status === 'HEALTHY';
  const telegramOk = telegram?.fresh === true && telegram.status === 'HEALTHY';
  const browserOk = worker?.details?.browserExecutableReady === true && browserState <= 1;
  const budgetOk = activeReserved <= dailyBudget + Number.EPSILON;

  const ready = workerOk && telegramOk && gmailIntegration.ok && budgetOk && browserOk;

  return {
    ready,
    paused: false,
    reason: ready ? null : 'AUTOMATION_NOT_READY',
    worker: {
      ok: workerOk,
      status: worker?.status ?? null,
      reason: workerOk ? null : (worker?.fresh ? worker?.status : 'WORKER_HEARTBEAT_STALE'),
    },
    telegram: {
      ok: telegramOk,
      status: telegram?.status ?? null,
      reason: telegramOk ? null : (telegram?.fresh ? telegram?.status : 'TELEGRAM_HEARTBEAT_STALE'),
    },
    gmail: {
      ok: gmailIntegration.ok,
      configured: gmailIntegration.details?.gmailConfigured as boolean,
      healthy: gmailIntegration.details?.gmailHealthy as boolean,
      reason: gmailIntegration.ok ? null : (gmailIntegration.reason ?? 'GMAIL_INTEGRATION_UNHEALTHY'),
    },
    budget: {
      ok: budgetOk,
      reason: budgetOk ? null : 'ACTIVE_RESERVATIONS_EXCEED_DAILY_CAP',
    },
    browserEngine: {
      ok: browserOk,
      ready: worker?.details?.browserExecutableReady === true,
      reason: browserOk ? null : 'BROWSER_ENGINE_NOT_READY',
    },
  };
}
