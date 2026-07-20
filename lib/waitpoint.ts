import { Prisma, type Waitpoint } from '@prisma/client';
import { prisma } from './db';
import { recordEvent, JobEventType } from './events';
import { notifyWaitpointOpened } from './notify';
import { logger } from '@/lib/logger';

/**
 * Human-in-the-loop waitpoint primitive.
 *
 * The `Waitpoint` row is the source of truth. Notifications are a *subscriber*
 * (lib/notify.ts) reacting to the open event — they never drive run state, so a
 * lost or duplicated notification can't corrupt anything.
 *
 * Resolve is state-guarded (`OPEN -> RESOLVED` only) via an atomic `updateMany`
 * with a status condition, so the classic serverless races are closed:
 *   - resolving an already-expired waitpoint is rejected (no double-resume);
 *   - two concurrent resolves: exactly one wins, the other is rejected.
 */

export const WaitpointKind = {
  APPROVE_DRAFT: 'APPROVE_DRAFT',
  ANSWER_QUESTION: 'ANSWER_QUESTION',
  SOLVE_CAPTCHA: 'SOLVE_CAPTCHA',
  CONFIRM_SUBMIT: 'CONFIRM_SUBMIT',
} as const;

export type WaitpointKind = (typeof WaitpointKind)[keyof typeof WaitpointKind];

export class WaitpointNotOpenError extends Error {
  constructor(
    public readonly id: string,
    public readonly currentStatus: string | null,
  ) {
    super(`Waitpoint ${id} is not OPEN (status: ${currentStatus ?? 'not found'})`);
    this.name = 'WaitpointNotOpenError';
  }
}

/** Open a waitpoint, record the event, and fire the (best-effort) notification. */
export async function openWaitpoint(args: {
  jobKey: string;
  kind: WaitpointKind;
  prompt: Prisma.InputJsonValue;
  expiresInMs?: number;
  reasonCode?: string;
  scopeType?: string;
  scopeKey?: string;
  resourceHash?: string;
}): Promise<Waitpoint> {
  const dedupe = {
    reason_code: args.reasonCode?.trim() || args.kind,
    scope_type: args.scopeType?.trim() || 'JOB',
    scope_key: args.scopeKey?.trim() || args.jobKey,
    resource_hash: args.resourceHash?.trim() || '',
  };
  const existing = await prisma.waitpoint.findFirst({ where: { status: 'OPEN', ...dedupe } });
  if (existing) {
    return prisma.waitpoint.update({
      where: { id: existing.id },
      data: {
        prompt: args.prompt,
        occurrence_count: { increment: 1 },
        expires_at: args.expiresInMs ? new Date(Date.now() + args.expiresInMs) : existing.expires_at,
      },
    });
  }

  let wp: Waitpoint;
  try {
    wp = await prisma.waitpoint.create({
      data: {
        job_key: args.jobKey,
        kind: args.kind,
        prompt: args.prompt,
        status: 'OPEN',
        expires_at: args.expiresInMs ? new Date(Date.now() + args.expiresInMs) : null,
        ...dedupe,
      },
    });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    const raced = await prisma.waitpoint.findFirstOrThrow({ where: { status: 'OPEN', ...dedupe } });
    return prisma.waitpoint.update({
      where: { id: raced.id },
      data: { prompt: args.prompt, occurrence_count: { increment: 1 } },
    });
  }

  await recordEvent({
    jobKey: args.jobKey,
    type: JobEventType.WAITPOINT_CREATED,
    payload: { waitpoint_id: wp.id, kind: wp.kind },
    source: 'system',
  });

  // Persist the durable notification before returning. Provider delivery still
  // happens asynchronously through DeliveryOutbox and can never mutate run state.
  await notifyWaitpointOpened(wp).catch((error) => {
    logger.error('Could not enqueue waitpoint notification:', { error: error instanceof Error ? error.message : String(error) });
  });

  return wp;
}

/**
 * Resolve a waitpoint. Returns the resolved row, or throws WaitpointNotOpenError
 * if it was already resolved/expired (the expiry race is rejected, not silently
 * applied). Idempotency-safe: a duplicate resolve of the same id just fails the
 * guard rather than re-running the downstream effect.
 */
export async function resolveWaitpoint(args: {
  id: string;
  resolution: Prisma.InputJsonValue;
}): Promise<Waitpoint> {
  const now = new Date();
  const result = await prisma.waitpoint.updateMany({
    where: {
      id: args.id,
      status: 'OPEN',
      OR: [{ expires_at: null }, { expires_at: { gt: now } }],
    },
    data: { status: 'RESOLVED', resolution: args.resolution, resolved_at: now },
  });

  if (result.count === 0) {
    const current = await prisma.waitpoint.findUnique({ where: { id: args.id } });
    throw new WaitpointNotOpenError(args.id, current?.status ?? null);
  }

  const wp = await prisma.waitpoint.findUniqueOrThrow({ where: { id: args.id } });
  await recordEvent({
    jobKey: wp.job_key,
    type: JobEventType.WAITPOINT_RESOLVED,
    payload: { waitpoint_id: wp.id, kind: wp.kind },
    source: 'human',
  });
  return wp;
}

/** Sweep overdue waitpoints to EXPIRED. Safe to call repeatedly (cron). */
export async function expireDueWaitpoints(now: Date = new Date()): Promise<number> {
  const due = await prisma.waitpoint.findMany({
    where: { status: 'OPEN', expires_at: { not: null, lt: now } },
    select: { id: true, job_key: true, kind: true },
  });
  if (due.length === 0) return 0;

  await prisma.waitpoint.updateMany({
    where: { id: { in: due.map((w) => w.id) }, status: 'OPEN' },
    data: { status: 'EXPIRED' },
  });

  // Record events only for the ones WE actually expired — some `due` rows may
  // have been RESOLVED between the findMany and the updateMany (the status guard
  // skipped them). Re-query the now-EXPIRED rows from this batch.
  const expired = await prisma.waitpoint.findMany({
    where: { id: { in: due.map((w) => w.id) }, status: 'EXPIRED' },
    select: { id: true, job_key: true, kind: true },
  });

  await Promise.all(
    expired.map((w) =>
      recordEvent({
        jobKey: w.job_key,
        type: JobEventType.WAITPOINT_EXPIRED,
        payload: { waitpoint_id: w.id, kind: w.kind },
        source: 'system',
      }),
    ),
  );
  return expired.length;
}

/** Is there a resolved waitpoint of this kind for the job? (Used by §A.2 gate.) */
export async function hasResolvedWaitpoint(jobKey: string, kind: WaitpointKind): Promise<boolean> {
  const count = await prisma.waitpoint.count({
    where: { job_key: jobKey, kind, status: 'RESOLVED' },
  });
  return count > 0;
}

function promptText(prompt: unknown): string {
  try {
    return JSON.stringify(prompt ?? {}).toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Only these should ever interrupt the user in the UI. Everything else is a
 * worker/autopilot problem and should retry, fail, or self-heal without a
 * "Bekräfta/komplettera" prompt.
 */
export function isHardHumanWaitpoint(input: Pick<Waitpoint, 'kind' | 'prompt'>): boolean {
  const text = promptText(input.prompt);
  if (input.kind === WaitpointKind.SOLVE_CAPTCHA) return true;
  if (input.kind === WaitpointKind.CONFIRM_SUBMIT) return false;
  if (input.kind !== WaitpointKind.ANSWER_QUESTION) return false;
  return /captcha|bankid|2fa|two[-\s]?factor|mfa|verification code|verifieringskod|bekräftelsekod|e-?postkod|sms[-\s]?kod|engångskod|one[-\s]?time code|personnummer|social security|ssn|national id|passnummer|passport|saknad sann|missing truthful|unknown factual|okänd information/.test(text);
}

/** Open waitpoints, newest first — for the review-queue UI. */
export async function listOpenWaitpoints() {
  const waitpoints = await prisma.waitpoint.findMany({
    where: { status: 'OPEN' },
    orderBy: { created_at: 'desc' },
  });
  return waitpoints.filter(isHardHumanWaitpoint);
}
