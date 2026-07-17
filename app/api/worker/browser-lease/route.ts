import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LEASE_MS = 2 * 60 * 1000;
const MAX_ACQUIRE_CAS_ATTEMPTS = 3;
const ENGINES = new Set(['STAGEHAND', 'PLAYWRIGHT', 'SKYVERN']);

type LeaseAction = 'ACQUIRE' | 'RENEW' | 'SET_ENGINE' | 'RELEASE';

type LeaseBody = {
  action?: LeaseAction;
  userId?: string;
  profileKey?: string;
  ownerTaskId?: string;
  leaseId?: string;
  fenceToken?: string;
  generation?: number;
  engine?: string;
  cdpUrl?: string | null;
};

function boundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function validFenceBinding(body: LeaseBody): body is LeaseBody & {
  leaseId: string;
  fenceToken: string;
  generation: number;
} {
  return boundedString(body.leaseId, 160)
    && boundedString(body.fenceToken, 256)
    && Number.isSafeInteger(body.generation)
    && Number(body.generation) >= 1;
}

function fenceRejected() {
  return NextResponse.json({
    success: false,
    error: 'BROWSER_LEASE_FENCE_REJECTED',
  }, { status: 409 });
}

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  const body = await req.json().catch(() => null) as LeaseBody | null;
  if (
    !body?.action
    || !['ACQUIRE', 'RENEW', 'SET_ENGINE', 'RELEASE'].includes(body.action)
    || !boundedString(body.userId, 160)
    || !boundedString(body.profileKey, 256)
    || !boundedString(body.ownerTaskId, 256)
  ) {
    return NextResponse.json({ success: false, error: 'INVALID_BROWSER_LEASE_REQUEST' }, { status: 400 });
  }
  if (body.engine !== undefined && !ENGINES.has(body.engine)) {
    return NextResponse.json({ success: false, error: 'INVALID_BROWSER_ENGINE' }, { status: 400 });
  }
  if (body.cdpUrl !== undefined && body.cdpUrl !== null && typeof body.cdpUrl !== 'string') {
    return NextResponse.json({ success: false, error: 'INVALID_BROWSER_CDP_URL' }, { status: 400 });
  }
  if (body.action !== 'ACQUIRE' && !validFenceBinding(body)) {
    return NextResponse.json({ success: false, error: 'BROWSER_LEASE_FENCE_REQUIRED' }, { status: 400 });
  }
  if (body.action === 'SET_ENGINE' && !body.engine) {
    return NextResponse.json({ success: false, error: 'BROWSER_ENGINE_REQUIRED' }, { status: 400 });
  }

  const userId = body.userId;
  const profileKey = body.profileKey;
  const ownerTaskId = body.ownerTaskId;

  return runAsOperator(async () => {
    const taskAuthorityActive = async (at: Date) => Boolean(await prisma.applyTask.findFirst({
      where: {
        id: ownerTaskId,
        user_id: userId,
        status: 'BROWSER_RUNNING',
        lease_until: { gt: at },
        OR: [
          { applyRun: { autopilot_run_id: null } },
          { applyRun: { autopilotRun: { status: 'RUNNING' } } },
        ],
      },
      select: { id: true },
    }));
    if (body.action === 'ACQUIRE') {
      for (let casAttempt = 0; casAttempt < MAX_ACQUIRE_CAS_ATTEMPTS; casAttempt += 1) {
        const now = new Date();
        if (!(await taskAuthorityActive(now))) return fenceRejected();
        const leaseUntil = new Date(now.getTime() + LEASE_MS);
        const fenceToken = randomBytes(32).toString('base64url');
        try {
          const result = await prisma.$transaction(async (tx) => {
            const where = {
              user_id_profile_key: {
                user_id: userId,
                profile_key: profileKey,
              },
            };
            const existing = await tx.browserLease.findUnique({ where });
            const heldByOther = existing
              && existing.status === 'ACTIVE'
              && existing.lease_until > now
              && existing.owner_task_id !== ownerTaskId;
            if (heldByOther) {
              return { kind: 'busy' as const, retryAt: existing.lease_until };
            }

            if (!existing) {
              const lease = await tx.browserLease.create({
                data: {
                  user_id: userId,
                  profile_key: profileKey,
                  owner_task_id: ownerTaskId,
                  fence_token: fenceToken,
                  generation: 1,
                  engine: body.engine ?? 'STAGEHAND',
                  status: 'ACTIVE',
                  cdp_url: body.cdpUrl ?? null,
                  lease_until: leaseUntil,
                },
              });
              return { kind: 'acquired' as const, lease };
            }

            const nextGeneration = existing.generation + 1;
            const updated = await tx.browserLease.updateMany({
              where: {
                id: existing.id,
                generation: existing.generation,
              },
              data: {
                owner_task_id: ownerTaskId,
                fence_token: fenceToken,
                generation: nextGeneration,
                engine: body.engine ?? existing.engine ?? 'STAGEHAND',
                status: 'ACTIVE',
                cdp_url: body.cdpUrl ?? null,
                lease_until: leaseUntil,
              },
            });
            if (updated.count !== 1) return { kind: 'retry' as const };
            const lease = await tx.browserLease.findUniqueOrThrow({ where: { id: existing.id } });
            return { kind: 'acquired' as const, lease };
          });

          if (result.kind === 'busy') {
            return NextResponse.json({
              success: false,
              error: 'BROWSER_PROFILE_BUSY',
              retryAt: result.retryAt.toISOString(),
            }, { status: 409 });
          }
          if (result.kind === 'retry') continue;
          return NextResponse.json({
            success: true,
            lease: {
              id: result.lease.id,
              fenceToken: result.lease.fence_token,
              generation: result.lease.generation,
              leaseUntil: result.lease.lease_until.toISOString(),
            },
          });
        } catch (error) {
          // A concurrent first acquisition may win the compound profile key.
          // Re-read and apply the same busy/CAS decision instead of converting
          // a normal fencing race into a 500 response.
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') continue;
          throw error;
        }
      }
      return NextResponse.json({
        success: false,
        error: 'BROWSER_LEASE_ACQUIRE_CONFLICT',
      }, { status: 409 });
    }

    // TypeScript cannot retain the narrowing across the transaction callback,
    // so copy the already-validated binding into immutable locals.
    const leaseId = body.leaseId!;
    const fenceToken = body.fenceToken!;
    const generation = body.generation!;
    const now = new Date();

    if (body.action === 'RELEASE') {
      const released = await prisma.browserLease.updateMany({
        where: {
          id: leaseId,
          user_id: userId,
          profile_key: profileKey,
          owner_task_id: ownerTaskId,
          fence_token: fenceToken,
          generation,
          status: 'ACTIVE',
        },
        data: { status: 'RELEASED', lease_until: now, cdp_url: null },
      });
      if (released.count !== 1) return fenceRejected();
      return NextResponse.json({ success: true, released: true });
    }

    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    if (!(await taskAuthorityActive(now))) return fenceRejected();
    const renewed = await prisma.browserLease.updateMany({
      where: {
        id: leaseId,
        user_id: userId,
        profile_key: profileKey,
        owner_task_id: ownerTaskId,
        fence_token: fenceToken,
        generation,
        status: 'ACTIVE',
        lease_until: { gt: now },
      },
      data: {
        lease_until: leaseUntil,
        ...(body.action === 'SET_ENGINE'
          ? { engine: body.engine!, cdp_url: body.cdpUrl ?? null }
          : {}),
      },
    });
    if (renewed.count !== 1) return fenceRejected();
    return NextResponse.json({
      success: true,
      lease: { id: leaseId, fenceToken, generation, leaseUntil: leaseUntil.toISOString() },
    });
  });
}
