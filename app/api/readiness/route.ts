import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { LOCAL_MODE } from '@/lib/local-mode';
import { upsertHeartbeat } from '@/lib/ops/heartbeats';
import { collectReadinessSnapshot, evaluateReadiness } from '@/lib/ops/readiness';
import { runtimeConfig } from '@/lib/runtime-config';
import { runWithTenant } from '@/lib/tenant';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  if (!LOCAL_MODE) {
    return NextResponse.json({ ready: false, error: 'DESKTOP_RUNTIME_REQUIRED' }, { status: 503 });
  }
  try {
    const email = process.env.NEXUS_LOCAL_USER_EMAIL;
    if (!email) {
      return NextResponse.json({ ready: false, error: 'LOCAL_IDENTITY_MISSING' }, { status: 503 });
    }
    const user = await prisma.user.findFirst({ where: { email: email.toLowerCase() }, select: { id: true } });
    if (!user) {
      return NextResponse.json({ ready: false, error: 'LOCAL_IDENTITY_NOT_PROVISIONED' }, { status: 503 });
    }
    const snapshot = await runWithTenant(user.id, async () => {
      const config = runtimeConfig();
      await upsertHeartbeat(user.id, {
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
      });
      return collectReadinessSnapshot(user.id);
    });
    const result = evaluateReadiness(snapshot);
    const config = runtimeConfig();
    return NextResponse.json({
      ready: result.ready,
      release: {
        releaseId: config.releaseId,
        commitId: config.buildSha,
        schemaVersion: config.schemaVersion,
        schemaHash: config.schemaHash,
        configHash: config.configHash,
        dependencyHash: config.dependencyHash,
      },
      checks: result.checks,
    }, { status: result.ready ? 200 : 503 });
  } catch (error) {
    logger.error('Readiness check failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ ready: false, error: 'READINESS_CHECK_FAILED' }, { status: 503 });
  }
}
