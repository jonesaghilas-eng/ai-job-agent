import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { LOCAL_MODE } from '@/lib/local-mode';
import { withUser } from '@/lib/with-tenant';
import { heartbeatState } from '@/lib/ops/heartbeats';
import { runtimeConfig } from '@/lib/runtime-config';
import { gmailCredentialFor } from '@/lib/gmail-credentials';
import { localSkyvernPid } from '@/lib/skyvern-pid';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const exec = promisify(execFile);
const docker = fs.existsSync('/Applications/Docker.app/Contents/Resources/bin/docker')
  ? '/Applications/Docker.app/Contents/Resources/bin/docker'
  : 'docker';

async function directoryBytes(directory: string) {
  try {
    const { stdout } = await exec('/usr/bin/du', ['-sk', directory], { timeout: 5000 });
    return Number(stdout.trim().split(/\s+/)[0] || 0) * 1024;
  } catch {
    return 0;
  }
}

async function containerStats() {
  try {
    const { stdout } = await exec(docker, ['stats', '--no-stream', '--format', '{{json .}}'], { timeout: 8000 });
    return stdout.split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try {
        const row = JSON.parse(line) as { Name?: string; MemUsage?: string; CPUPerc?: string };
        if (!row.Name?.startsWith('skyvern-local-') && row.Name !== 'mac-app-postgres-1') return [];
        return [{ name: row.Name, memory: row.MemUsage ?? '', cpu: row.CPUPerc ?? '' }];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

async function localSkyvernProcess() {
  const pidFile = path.join(process.env.NEXUS_STATE_DIR || path.join(os.homedir(), '.nexus-data'), 'skyvern.pid');
  try {
    const pid = localSkyvernPid(await fs.promises.readFile(pidFile, 'utf8'));
    if (!pid) return null;
    process.kill(pid, 0);
    const { stdout } = await exec('/bin/ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 3000 });
    const rssBytes = Math.max(0, Number(stdout.trim()) || 0) * 1024;
    return { pid, rssBytes };
  } catch {
    return null;
  }
}

export async function GET() {
  if (!LOCAL_MODE) return NextResponse.json({ success: false, error: 'Local system status is available only in Nexus Desktop' }, { status: 404 });
  return withUser(async (user) => {
    const config = runtimeConfig();
    const stateDir = process.env.NEXUS_STATE_DIR || path.join(os.homedir(), '.nexus-data');
    const paused = fs.existsSync(path.join(stateDir, 'paused'));
    const draining = fs.existsSync(path.join(stateDir, 'draining'));
    const [stats, skyvernProcess, browserBytes, counts, heartbeats] = await Promise.all([
      containerStats(),
      localSkyvernProcess(),
      directoryBytes(path.join(stateDir, 'worker-profile')),
      Promise.all([
        prisma.job.count({ where: { user_id: user.id } }),
        prisma.application.count({ where: { user_id: user.id } }),
        prisma.jobEvent.count({ where: { user_id: user.id } }),
        prisma.candidateFact.count({ where: { user_id: user.id } }),
      ]),
      prisma.serviceHeartbeat.findMany({
        where: { user_id: user.id },
        orderBy: { last_tick_at: 'desc' },
      }),
    ]);
    const latest = new Map<string, (typeof heartbeats)[number]>();
    for (const heartbeat of heartbeats) {
      if (!latest.has(heartbeat.service)) latest.set(heartbeat.service, heartbeat);
    }
    const service = (name: string) => {
      const heartbeat = latest.get(name);
      if (!heartbeat) return { status: 'STOPPED', fresh: false, ageMs: null, lastSuccessAt: null, lastError: null };
      const state = heartbeatState(heartbeat.last_tick_at, heartbeat.status);
      return {
        status: state.effectiveStatus,
        fresh: state.fresh,
        ageMs: state.ageMs,
        lastSuccessAt: heartbeat.last_success_at,
        lastError: heartbeat.last_error,
        buildSha: heartbeat.build_sha,
        configHash: heartbeat.config_hash,
        activeLeaseId: heartbeat.active_lease_id,
        details: heartbeat.details,
      };
    };
    const worker = service('worker');
    const telegram = service('telegram');
    const gmail = service('gmail');
    const legacySkyvern = stats.find((row) => row.name === 'skyvern-local-skyvern-1');
    const workerHealthy = worker.status === 'HEALTHY' && worker.fresh;
    const executionState = paused ? 'PAUSED' : draining ? 'DRAINING' : workerHealthy ? 'READY' : 'ATTENTION';
    const gmailConnected = Boolean(await gmailCredentialFor(user));
    return NextResponse.json({
      success: true,
      status: {
        controlPlane: { state: 'READY', label: 'Appen är redo' },
        executionPlane: {
          state: executionState,
          label: paused ? 'Autonom drift pausad' : draining ? 'Arbete dräneras' : workerHealthy ? 'Automation redo' : 'Automation behöver kontroll',
          paused,
          draining,
        },
        integrations: {
          state: telegram.status === 'HEALTHY' || gmail.status === 'HEALTHY' ? 'PARTIAL' : 'OPTIONAL',
          label: 'Integrationer är valfria för kontrollplanet',
        },
      },
      runtime: {
        mode: config.mode,
        releaseId: config.releaseId,
        buildSha: config.buildSha,
        schemaVersion: config.schemaVersion,
        schemaHash: config.schemaHash,
        configHash: config.configHash,
        dependencyHash: config.dependencyHash,
        models: config.models,
        budgets: config.budgets,
      },
      machine: { totalMemory: os.totalmem(), freeMemory: os.freemem(), loadAverage: os.loadavg()[0], cpuCount: os.cpus().length },
      services: {
        database: { status: 'HEALTHY', fresh: true },
        worker,
        telegram,
        stagehand: {
          status: config.browser.stagehandEnabled && worker.status === 'HEALTHY' ? 'HEALTHY' : config.browser.stagehandEnabled ? 'STOPPED' : 'DISABLED',
          model: config.models.normal,
          owned: config.browser.stagehandOwned,
        },
        skyvern: {
          status: skyvernProcess || legacySkyvern ? 'HEALTHY' : config.browser.skyvernEnabled ? 'SLEEPING' : 'DISABLED',
          memoryBytes: skyvernProcess?.rssBytes ?? null,
          memory: legacySkyvern?.memory ?? null,
          pid: skyvernProcess?.pid ?? null,
        },
        gmailOAuth: process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET ? 'configured' : 'missing',
        gmail: {
          ...gmail,
          connected: gmailConnected,
          email: user.gmail_email,
          lastSweepAt: user.gmail_last_sweep_at,
        },
      },
      storage: { jobs: counts[0], applications: counts[1], events: counts[2], candidateFacts: counts[3], browserProfileBytes: browserBytes },
    });
  });
}
