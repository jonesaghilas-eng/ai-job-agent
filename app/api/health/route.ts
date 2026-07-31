import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { runtimeConfig } from '@/lib/runtime-config';
import { runWithTenant } from '@/lib/tenant';
import { upsertHeartbeat } from '@/lib/ops/heartbeats';
import { logger } from '@/lib/logger';
import { collectSchemaIdentity } from '@/lib/ops/readiness';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Health check — verifies the app can reach the database. Hit this right after
 * setting DATABASE_URL to confirm production is wired correctly:
 *   200 { ok: true,  db: "connected" }     → ready to test
 *   503 { ok: false, db: "unreachable" }   → DATABASE_URL is wrong/unreachable
 */
export async function GET() {
  try {
    await prisma.$queryRawUnsafe('SELECT 1');
    const config = runtimeConfig();
    const actualSchema = await collectSchemaIdentity();
    const controlPlaneReady = actualSchema.version === config.schemaVersion
      && actualSchema.hash === config.schemaHash;
    let apiHeartbeat = false;
    const email = process.env.NEXUS_LOCAL_USER_EMAIL;
    if (email) {
      const user = await prisma.user.findFirst({ where: { email: email.toLowerCase() }, select: { id: true } });
      if (user) {
        try {
          await runWithTenant(user.id, () => upsertHeartbeat(user.id, {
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
    return NextResponse.json({
      ok: true,
      db: 'connected',
      apiHeartbeat,
      releaseId: config.releaseId,
      commitId: config.buildSha,
      schemaVersion: config.schemaVersion,
      schemaHash: config.schemaHash,
      actualSchemaVersion: actualSchema.version,
      actualSchemaHash: actualSchema.hash,
      controlPlaneReady,
      automationReady: false,
      configHash: config.configHash,
    });
  } catch (error) {
    logger.error('Health check failed:', { error: error instanceof Error ? error.message : String(error) });
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return NextResponse.json({ ok: false, db: 'unreachable', reason }, { status: 503 });
  }
}
