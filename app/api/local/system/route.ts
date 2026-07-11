import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { LOCAL_MODE } from '@/lib/local-mode';
import { resolveLlmForUser } from '@/lib/ai-tasks';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const exec = promisify(execFile);
const repo = process.cwd();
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

export async function GET() {
  if (!LOCAL_MODE) return NextResponse.json({ success: false, error: 'Local system status is available only in Nexus Desktop' }, { status: 404 });
  return withUser(async (user) => {
    const [llm, stats, browserBytes, counts] = await Promise.all([
      resolveLlmForUser(user).catch(() => null),
      containerStats(),
      directoryBytes(path.join(repo, '.nexus-local', 'worker-profile')),
      Promise.all([
        prisma.job.count(), prisma.application.count(), prisma.jobEvent.count(), prisma.profileNode.count(),
      ]),
    ]);
    const skyvern = stats.find((row) => row.name === 'skyvern-local-skyvern-1');
    return NextResponse.json({
      success: true,
      machine: { totalMemory: os.totalmem(), freeMemory: os.freemem(), loadAverage: os.loadavg()[0], cpuCount: os.cpus().length },
      services: {
        database: 'connected', worker: 'running', stagehand: llm?.score.apiKey ? 'ready' : 'missing_key',
        stagehandProvider: llm?.score.provider ?? null, stagehandModel: llm?.score.model ?? null,
        skyvern: skyvern ? 'running' : 'sleeping', skyvernMemory: skyvern?.memory ?? null,
        gmailOAuth: process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET ? 'configured' : 'missing',
        gmail: user.gmail_refresh_token ? 'connected' : 'needs_consent',
      },
      storage: { jobs: counts[0], applications: counts[1], events: counts[2], profileNodes: counts[3], browserProfileBytes: browserBytes },
    });
  });
}
