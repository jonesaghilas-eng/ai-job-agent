import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { heartbeatState } from '@/lib/ops/heartbeats';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Operational health and durable operator alerts. */
export async function GET() {
  try {
    return await withUser(async (user) => {
      const now = new Date();
      const staleBefore = new Date(now.getTime() - 45_000);
      const stateDir = process.env.NEXUS_STATE_DIR || path.join(os.homedir(), '.nexus-data');
      const backupFailed = fs.existsSync(path.join(stateDir, 'backup.failed'));
      const [
        deadLetterCount,
        deadLetters,
        recent,
        uncertainSubmissions,
        uncertainExternalRuns,
        staleExternalRuns,
        staleBudgetReservations,
        staleBrowserLeases,
        heartbeats,
      ] = await Promise.all([
        prisma.deadLetter.count({ where: { resolved_at: null } }),
        prisma.deadLetter.findMany({
          where: { resolved_at: null },
          orderBy: { created_at: 'desc' },
          take: 50,
        }),
        prisma.sourceRun.findMany({ orderBy: { started_at: 'desc' }, take: 60 }),
        prisma.applyTask.count({
          where: { status: { in: ['SUBMIT_UNVERIFIED', 'POSSIBLY_COMMITTED', 'UNKNOWN_EXTERNAL_STATE'] } },
        }),
        prisma.externalAgentRun.count({
          where: { status: { in: ['CREATE_UNCERTAIN', 'UNKNOWN_EXTERNAL_STATE'] } },
        }),
        prisma.externalAgentRun.count({
          where: {
            status: { in: ['PENDING', 'STARTING', 'RUNNING'] },
            OR: [
              { deadline_at: { lt: now } },
              { heartbeat_at: { lt: staleBefore } },
              { heartbeat_at: null, created_at: { lt: staleBefore } },
            ],
          },
        }),
        prisma.budgetReservation.count({ where: { status: 'RESERVED', expires_at: { lt: now } } }),
        prisma.browserLease.count({ where: { status: 'ACTIVE', lease_until: { lt: now } } }),
        prisma.serviceHeartbeat.findMany({
          where: { user_id: user.id },
          orderBy: { last_tick_at: 'desc' },
        }),
      ]);

      // Latest status per source.
      const sources: Record<string, { status: string; fetched: number; at: Date }> = {};
      for (const r of recent) {
        if (!sources[r.source]) sources[r.source] = { status: r.status, fetched: r.fetched, at: r.started_at };
      }
      const latestHeartbeat = new Map<string, (typeof heartbeats)[number]>();
      for (const heartbeat of heartbeats) {
        if (!latestHeartbeat.has(heartbeat.service)) latestHeartbeat.set(heartbeat.service, heartbeat);
      }
      const staleServices = ['api', 'worker', 'telegram'].filter((service) => {
        const heartbeat = latestHeartbeat.get(service);
        return !heartbeat || !heartbeatState(heartbeat.last_tick_at, heartbeat.status).fresh;
      });
      const alerts = [
        { code: 'UNRESOLVED_DEAD_LETTERS', severity: 'P1', count: deadLetterCount },
        { code: 'UNCERTAIN_SUBMISSIONS', severity: 'P0', count: uncertainSubmissions },
        { code: 'UNKNOWN_EXTERNAL_RUNS', severity: 'P0', count: uncertainExternalRuns },
        { code: 'STALE_EXTERNAL_RUNS', severity: 'P1', count: staleExternalRuns },
        { code: 'EXPIRED_BUDGET_RESERVATIONS', severity: 'P1', count: staleBudgetReservations },
        { code: 'EXPIRED_BROWSER_LEASES', severity: 'P1', count: staleBrowserLeases },
        { code: 'STALE_REQUIRED_SERVICES', severity: 'P1', count: staleServices.length, services: staleServices },
        { code: 'BACKUP_FAILED', severity: 'P1', count: backupFailed ? 1 : 0 },
      ].filter((alert) => alert.count > 0);

      return NextResponse.json({
        success: true,
        operational_ready: alerts.length === 0,
        alerts,
        dead_letter_count: deadLetterCount,
        dead_letters: deadLetters.map((letter) => {
          const payload = letter.payload && typeof letter.payload === 'object' && !Array.isArray(letter.payload)
            ? { ...(letter.payload as Record<string, unknown>) }
            : letter.payload;
          if (payload && typeof payload === 'object' && 'screenshot' in payload) {
            delete payload.screenshot;
            payload.screenshotAvailable = true;
          }
          return { ...letter, payload };
        }),
        sources,
      });
    });
  } catch (error) {
    logger.error('Ops read failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: 'Failed to read ops' }, { status: 500 });
  }
}
