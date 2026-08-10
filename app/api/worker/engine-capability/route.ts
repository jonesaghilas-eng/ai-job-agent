import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator } from '@/lib/tenant';
import { encodeCapability, issueEngineCapability, STAGEHAND_PILOT_VERSION, SKYVERN_PILOT_VERSION } from '@/lib/engine-capability';
import { releaseId } from '@/lib/release-identity';
import { parsePreferences } from '@/lib/preferences';
import { AUTONOMY_POLICY_VERSION, getAutonomyPolicy } from '@/lib/autonomy/policy';
import { OPENROUTER_CONSENT_VERSION, getTenantOpenRouterKeyRef } from '@/lib/openrouter';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MOTOR_CAPABILITY_LIFETIME_MS = 2 * 60 * 1000;
const ENGINES = new Set(['stagehand', 'skyvern']);

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const body = await req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ success: false, error: 'INVALID_JSON' }, { status: 400 });

  const engine = body.engine;
  const userId = body.userId;
  const taskId = body.taskId;
  const attempt = body.attempt;
  const cancelEpoch = body.cancelEpoch;
  const workerId = body.workerId;
  const leaseId = body.leaseId;
  const fenceToken = body.fenceToken;
  const generation = body.generation;

  if (!engine || typeof engine !== 'string' || !ENGINES.has(engine)) {
    return NextResponse.json({ success: false, error: 'INVALID_ENGINE' }, { status: 400 });
  }
  if (!userId || typeof userId !== 'string') {
    return NextResponse.json({ success: false, error: 'USER_ID_REQUIRED' }, { status: 400 });
  }
  if (!taskId || typeof taskId !== 'string') {
    return NextResponse.json({ success: false, error: 'TASK_ID_REQUIRED' }, { status: 400 });
  }
  if (!Number.isSafeInteger(attempt) || Number(attempt) < 0) {
    return NextResponse.json({ success: false, error: 'ATTEMPT_REQUIRED' }, { status: 400 });
  }
  if (!Number.isSafeInteger(cancelEpoch) || Number(cancelEpoch) < 0) {
    return NextResponse.json({ success: false, error: 'CANCEL_EPOCH_REQUIRED' }, { status: 400 });
  }
  if (!workerId || typeof workerId !== 'string') {
    return NextResponse.json({ success: false, error: 'WORKER_ID_REQUIRED' }, { status: 400 });
  }
  if (!leaseId || typeof leaseId !== 'string') {
    return NextResponse.json({ success: false, error: 'LEASE_ID_REQUIRED' }, { status: 400 });
  }
  if (!fenceToken || typeof fenceToken !== 'string') {
    return NextResponse.json({ success: false, error: 'FENCE_TOKEN_REQUIRED' }, { status: 400 });
  }
  if (!Number.isSafeInteger(generation) || Number(generation) < 1) {
    return NextResponse.json({ success: false, error: 'GENERATION_REQUIRED' }, { status: 400 });
  }

  const now = new Date();

  return runAsOperator(async () => {
    const [task, lease, user] = await Promise.all([
      prisma.applyTask.findFirst({
        where: {
          id: taskId,
          user_id: userId,
          attempt_count: Number(attempt),
          cancel_epoch: Number(cancelEpoch),
          worker_id: workerId,
          status: 'BROWSER_RUNNING',
          lease_until: { gt: now },
        },
        select: { id: true, job_id: true, user_id: true, cancel_epoch: true },
      }),
      prisma.browserLease.findFirst({
        where: {
          id: leaseId,
          user_id: userId,
          owner_task_id: taskId,
          fence_token: fenceToken,
          generation: Number(generation),
          engine: engine === 'stagehand' ? 'STAGEHAND' : 'SKYVERN',
          status: 'ACTIVE',
          lease_until: { gt: now },
        },
        select: { id: true, user_id: true, owner_task_id: true, engine: true, generation: true, fence_token: true },
      }),
      prisma.user.findUnique({
        where: { id: userId },
        select: { preferences_json: true },
      }),
    ]);

    if (!task || !lease || !user || task.id !== taskId) {
      return NextResponse.json({ success: false, error: 'MOTOR_HANDOFF_FENCE_REJECTED' }, { status: 409 });
    }

    const prefs = parsePreferences(user.preferences_json);
    const autonomyPolicy = getAutonomyPolicy(prefs);

    const engineSwitch = engine === 'stagehand' ? process.env.STAGEHAND_ENABLED : process.env.SKYVERN_ENABLED;
    if (engineSwitch !== 'true') {
      return NextResponse.json({ success: false, error: 'ENGINE_DISABLED' }, { status: 403 });
    }

    const openRouterKeyRef = await getTenantOpenRouterKeyRef(userId);
    if (!openRouterKeyRef) {
      return NextResponse.json({ success: false, error: 'MODEL_KEY_REF_MISSING' }, { status: 403 });
    }

    if (prefs.external_model_consent_version !== OPENROUTER_CONSENT_VERSION) {
      return NextResponse.json({ success: false, error: 'OPENROUTER_CONSENT_VERSION_MISMATCH' }, { status: 403 });
    }

    if (autonomyPolicy.version !== AUTONOMY_POLICY_VERSION) {
      return NextResponse.json({ success: false, error: 'AUTONOMY_POLICY_VERSION_MISMATCH' }, { status: 403 });
    }

    if (
      autonomyPolicy.budgets.dayUsd <= 0
      || autonomyPolicy.budgets.missionUsd <= 0
      || autonomyPolicy.budgets.visionUsd <= 0
    ) {
      return NextResponse.json({ success: false, error: 'AUTONOMY_BUDGET_NOT_POSITIVE' }, { status: 403 });
    }

    const consentVersion = prefs.external_model_consent_version || prefs.autonomy_policy_version || AUTONOMY_POLICY_VERSION;
    const policyVersion = engine === 'stagehand' ? STAGEHAND_PILOT_VERSION : SKYVERN_PILOT_VERSION;
    const leaseSnapshot = `${leaseId}:${fenceToken}:${generation}`;

    try {
      const cap = issueEngineCapability({
        userId,
        engine: engine as 'stagehand' | 'skyvern',
        releaseId: releaseId(),
        policyVersion,
        consentVersion,
        taskId,
        attempt: Number(attempt),
        cancelEpoch: Number(cancelEpoch),
        workerId,
        leaseSnapshot,
        fenceSnapshot: leaseSnapshot,
        expiresAt: new Date(Date.now() + MOTOR_CAPABILITY_LIFETIME_MS).toISOString(),
      });
      return NextResponse.json({ success: true, capability: encodeCapability(cap) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return NextResponse.json({ success: false, error: `CAPABILITY_ISSUE_FAILED:${message}` }, { status: 500 });
    }
  });
}
