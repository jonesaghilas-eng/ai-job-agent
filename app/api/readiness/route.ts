import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { LOCAL_MODE } from '@/lib/local-mode';
import { upsertHeartbeat } from '@/lib/ops/heartbeats';
import { collectReadinessSnapshot, collectSchemaIdentity, evaluateReadiness } from '@/lib/ops/readiness';
import { runtimeConfig } from '@/lib/runtime-config';
import { runAsOperator, runWithTenant } from '@/lib/tenant';
import { logger } from '@/lib/logger';
import {
  checkWorkerImport,
  collectDiskMargin,
  collectIntegrationHealth,
  collectSingletonStatus,
  isGlobalPauseActive,
} from '@/lib/ops/system-readiness';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  if (!LOCAL_MODE) {
    return NextResponse.json({ ready: false, error: 'DESKTOP_RUNTIME_REQUIRED' }, { status: 503 });
  }
  try {
    const email = process.env.NEXUS_LOCAL_USER_EMAIL?.toLowerCase();
    const users = await runAsOperator(() => prisma.user.findMany({
      where: { is_quarantined: false },
      orderBy: { created_at: 'asc' },
      select: { id: true, email: true },
    }));
    const user = users.find((candidate) => email && candidate.email?.toLowerCase() === email) ?? users[0];

    const config = runtimeConfig();
    const schema = await runAsOperator(() => collectSchemaIdentity());

    const extraChecks = [
      (() => {
        const singleton = collectSingletonStatus(config.releaseId);
        return {
          name: 'singleton',
          ok: singleton.ok,
          reason: singleton.ok ? null : (singleton.reason ?? 'SUPERVISOR_NOT_READY'),
          details: {
            pid: singleton.pid,
            alive: singleton.alive,
            releaseId: singleton.releaseId,
            buildSha: singleton.buildSha,
            nonce: singleton.nonce,
            startedAt: singleton.startedAt,
            children: singleton.children,
          },
        };
      })(),
      await checkWorkerImport(),
      collectDiskMargin(),
    ];

    if (!user) {
      // A clean installation must be able to display the profile chooser and
      // onboarding before any tenant exists. Verify the immutable schema here;
      // per-profile automation readiness begins only after explicit creation.
      const ready = schema.version === config.schemaVersion && schema.hash === config.schemaHash
        && extraChecks.every((check) => check.ok);
      return NextResponse.json({
        ready,
        onboardingRequired: true,
        release: {
          releaseId: config.releaseId,
          commitId: config.buildSha,
          schemaVersion: config.schemaVersion,
          schemaHash: config.schemaHash,
          configHash: config.configHash,
          dependencyHash: config.dependencyHash,
        },
        checks: [
          { name: 'schema', ok: schema.version === config.schemaVersion && schema.hash === config.schemaHash, reason: (schema.version === config.schemaVersion && schema.hash === config.schemaHash) ? null : 'SCHEMA_VERSION_MISMATCH', details: { expectedVersion: config.schemaVersion, actualVersion: schema.version } },
          { name: 'profile_activation', ok: true, reason: null, details: { onboardingRequired: true } },
          ...extraChecks,
        ],
      }, { status: ready ? 200 : 503 });
    }

    const [snapshot, integrationCheck] = await Promise.all([
      runWithTenant(user.id, async () => {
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
      }),
      collectIntegrationHealth(user.id),
    ]);

    const result = evaluateReadiness(snapshot);
    const allChecks = [...result.checks, ...extraChecks, integrationCheck];
    const allReady = result.ready && extraChecks.every((check) => check.ok) && integrationCheck.ok
      && !isGlobalPauseActive();

    return NextResponse.json({
      ready: allReady,
      release: {
        releaseId: config.releaseId,
        commitId: config.buildSha,
        schemaVersion: config.schemaVersion,
        schemaHash: config.schemaHash,
        configHash: config.configHash,
        dependencyHash: config.dependencyHash,
      },
      checks: allChecks,
    }, { status: allReady ? 200 : 503 });
  } catch (error) {
    logger.error('Readiness check failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ ready: false, error: 'READINESS_CHECK_FAILED' }, { status: 503 });
  }
}
