import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { runtimeConfig } from '@/lib/runtime-config';
import { runAsOperator, runWithTenant } from '@/lib/tenant';
import { upsertHeartbeat } from '@/lib/ops/heartbeats';
import { logger } from '@/lib/logger';
import { collectSchemaIdentity } from '@/lib/ops/readiness';
import { collectAutomationHealth, isGlobalPauseActive } from '@/lib/ops/system-readiness';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    await prisma.$queryRawUnsafe('SELECT 1');
    const config = runtimeConfig();
    const actualSchema = await collectSchemaIdentity();
    const controlPlaneReady = actualSchema.version === config.schemaVersion
      && actualSchema.hash === config.schemaHash;

    let apiHeartbeat = false;
    let user: { id: string } | null = null;
    const email = process.env.NEXUS_LOCAL_USER_EMAIL;
    if (email) {
      user = await runAsOperator(() =>
        prisma.user.findFirst({ where: { email: email.toLowerCase() }, select: { id: true } })
      ) ?? null;
      if (user) {
        const userId = user.id;
        try {
          await runWithTenant(user.id, () => upsertHeartbeat(userId, {
            service: 'api',
            instanceId: process.env.NEXUS_API_INSTANCE_ID || `api-${process.pid}`,
            status: 'HEALTHY',
            buildSha: config.buildSha,
            configHash: config.configHash,
            success: true,
            details: {
              releaseId: config.releaseId,
              schemaVersion: config.schemaVersion,
              schemaHash: config.schemaHash,
              dependencyHash: config.dependencyHash,
            },
          }));
          apiHeartbeat = true;
        } catch (heartbeatError) {
          logger.error('API heartbeat write failed:', { error: heartbeatError instanceof Error ? heartbeatError.message : String(heartbeatError) });
        }
      }
    }

    const paused = isGlobalPauseActive();
    let automation;
    try {
      automation = await collectAutomationHealth();
    } catch (automationError) {
      logger.error('Automation health collection failed:', { error: automationError instanceof Error ? automationError.message : String(automationError) });
      automation = {
        ready: false,
        paused,
        reason: 'AUTOMATION_HEALTH_FAILED',
        worker: { ok: false, status: null, reason: 'AUTOMATION_HEALTH_FAILED' },
        telegram: { ok: false, status: null, reason: 'AUTOMATION_HEALTH_FAILED' },
        gmail: { ok: false, configured: false, healthy: false, reason: 'AUTOMATION_HEALTH_FAILED' },
        budget: { ok: false, reason: 'AUTOMATION_HEALTH_FAILED' },
        browserEngine: { ok: false, ready: false, reason: 'AUTOMATION_HEALTH_FAILED' },
      };
    }

    const controlPlane = {
      ready: controlPlaneReady,
      db: 'connected' as const,
      api: 'up' as const,
      releaseId: config.releaseId,
      commitId: config.buildSha,
      schemaVersion: config.schemaVersion,
      schemaHash: config.schemaHash,
      actualSchemaVersion: actualSchema.version,
      actualSchemaHash: actualSchema.hash,
    };

    // 200 if the control plane is healthy and either automation is ready, the
    // runtime is intentionally paused, or no user has onboarded yet. 503 means
    // the control plane is up but automation is not ready to accept work.
    const ok = controlPlaneReady && (paused || automation.ready || !user);
    const status = ok ? 200 : 503;

    return NextResponse.json({
      ok: controlPlaneReady,
      paused,
      controlPlane,
      automation,
      apiHeartbeat,
      releaseId: config.releaseId,
      commitId: config.buildSha,
      configHash: config.configHash,
      dependencyHash: config.dependencyHash,
    }, { status });
  } catch (error) {
    logger.error('Health check failed:', { error: error instanceof Error ? error.message : String(error) });
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return NextResponse.json({
      ok: false,
      paused: false,
      controlPlane: { ready: false, db: 'unreachable', reason },
      automation: {
        ready: false,
        paused: false,
        reason: 'CONTROL_PLANE_DOWN',
        worker: { ok: false, status: null, reason: 'CONTROL_PLANE_DOWN' },
        telegram: { ok: false, status: null, reason: 'CONTROL_PLANE_DOWN' },
        gmail: { ok: false, configured: false, healthy: false, reason: 'CONTROL_PLANE_DOWN' },
        budget: { ok: false, reason: 'CONTROL_PLANE_DOWN' },
        browserEngine: { ok: false, ready: false, reason: 'CONTROL_PLANE_DOWN' },
      },
    }, { status: 503 });
  }
}
