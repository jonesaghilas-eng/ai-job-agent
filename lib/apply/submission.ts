import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Prisma, type SubmissionIntent } from '@prisma/client';
import { prisma } from '../db';
import { recordEvent, JobEventType } from '../events';
import { hasResolvedWaitpoint, WaitpointKind } from '../waitpoint';
import { parsePreferences } from '../preferences';
import { getAutonomyPolicy, canPerformRight, policyHash as autonomyPolicyHash } from '../autonomy/policy';
import { jobSnapshotHash, hashVerifiedCandidateSnapshot } from './snapshot-hashes';
import { verifiedCandidateSnapshot } from '../profile-memory';
import { submissionDocumentHash } from './document-snapshot';
import { resolveCurrentCvUpload } from './cv-artifact';

/**
 * Irreversible submission boundary.
 *
 * Browser submission is a capability flow:
 * PREPARED -> (daily quota + consumed FINAL_SUBMIT grant) -> IN_FLIGHT
 *            -> VERIFIED only with qualifying host evidence
 *            -> SUBMIT_UNVERIFIED for every ambiguous outcome.
 *
 * `claim-submit` consumes the one-use grant before returning it to the worker.
 * This is deliberate: transferring the token is the authorization for exactly
 * one immediate click, and a second claim cannot issue another token.
 */

export type SubmissionMode = 'API_AUTO' | 'BROWSER_ASSISTED' | 'HUMAN_ONLY';
export type EvidenceStrength = 'STRONG' | 'MEDIUM' | 'WEAK';

export const FINAL_SUBMIT_GRANT_TTL_MS = 45_000;
export const DEFAULT_DAILY_SUBMIT_CAP = 3;

export type SubmissionEvidenceInput = {
  // Accepted for wire compatibility, but never trusted. The server recomputes it.
  strength?: EvidenceStrength | string;
  source?: string;
  type?: string;
  value?: string;
  hash?: string;
  correlationKey?: string;
};

export type ClassifiedSubmissionEvidence = {
  source: string;
  type: string;
  strength: EvidenceStrength;
  correlationKey: string | null;
  evidenceHash: string;
  hostObserved: boolean;
};

export type FinalSubmitGrant = {
  token: string;
  kind: 'FINAL_SUBMIT';
  grantId: string;
  intentId: string;
  userId: string;
  jobKey: string;
  taskId?: string;
  attempt?: number;
  workerId: string | null;
  leaseSnapshot: string | null;
  fenceSnapshot: string | null;
  fenceGeneration: number | null;
  cancelEpoch: number | null;
  policyHash: string;
  factHash: string | null;
  jobHash: string;
  documentHash: string | null;
  snapshotHash: string;
  quotaReservationId: string;
  dayKey: string;
  slot: number;
  cap: number;
  origin: string;
  ttlMs: number;
  issuedAt: string;
  expiresAt: string;
};

export type ClaimSubmitBinding = {
  userId?: string;
  taskId?: string;
  attempt?: number;
  workerId?: string;
  leaseToken?: string;
  browserFence?: string;
  browserLeaseGeneration?: number;
  cancelEpoch?: number;
  policyHash?: string;
  factHash?: string;
  documentHash?: string;
  origin?: string;
};

export type ClaimResult =
  | { ok: true; intent: SubmissionIntent; intentId: string; grant: FinalSubmitGrant }
  | {
      ok: false;
      reason:
        | 'already_verified'
        | 'no_commit'
        | 'in_flight'
        | 'quota_disabled'
        | 'quota_exceeded'
        | 'stale_snapshot'
        | 'invalid_origin'
        | 'autonomy_submit_not_consented';
    };

export type ConfirmGrantResult =
  | {
      ok: true;
      intent: SubmissionIntent;
      applyRunIds: string[];
      evidence: { strong: number; independentMedium: number };
    }
  | {
      ok: false;
      reason:
        | 'no_intent'
        | 'intent_mismatch'
        | 'grant_missing'
        | 'grant_not_consumed'
        | 'grant_snapshot_mismatch'
        | 'evidence_not_qualified';
      intent?: SubmissionIntent;
      applyRunIds: string[];
    };

export type SubmitOutcome =
  | { status: 'VERIFIED'; intent: SubmissionIntent; externalRef?: string }
  | { status: 'ALREADY_VERIFIED'; intent: SubmissionIntent }
  | { status: 'SUBMIT_UNVERIFIED'; intent: SubmissionIntent; externalRef?: string }
  | { status: 'BLOCKED_NO_COMMIT'; intent: SubmissionIntent }
  | { status: 'NEEDS_VERIFICATION'; intent: SubmissionIntent };

type GrantRow = {
  id: string;
  user_id: string;
  intent_id: string;
  quota_reservation_id: string;
  token_hash: string;
  kind: string;
  status: string;
  job_key: string;
  task_id: string | null;
  attempt: number | bigint | null;
  worker_id: string | null;
  lease_snapshot: string | null;
  fence_snapshot: string | null;
  cancel_epoch: number | bigint | null;
  policy_hash: string;
  fact_hash: string | null;
  job_hash: string | null;
  document_hash: string | null;
  origin: string;
  snapshot_hash: string;
  ttl_ms: number | bigint;
  issued_at: Date | string;
  expires_at: Date | string;
  consumed_at: Date | string;
  completed_at: Date | string | null;
};

type QuotaRow = {
  id: string;
  user_id: string;
  intent_id: string;
  day_key: string;
  slot: number | bigint;
  daily_cap: number | bigint;
  status: string;
};

type Snapshot = {
  userId: string;
  jobKey: string;
  taskId: string | null;
  attempt: number | null;
  workerId: string | null;
  leaseSnapshot: string | null;
  fenceSnapshot: string | null;
  fenceGeneration: number | null;
  cancelEpoch: number | null;
  policyHash: string;
  factHash: string | null;
  jobHash: string;
  documentHash: string | null;
  origin: string;
};

class ClaimAbort extends Error {
  constructor(readonly reason: Extract<ClaimResult, { ok: false }>['reason']) {
    super(reason);
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, nested]) => [key, canonical(nested)]),
    );
  }
  return value;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hashSnapshot(value: unknown): string {
  return sha256(JSON.stringify(canonical(value)));
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function isExactSubmitWaitpointBinding(
  promptValue: unknown,
  resolutionValue: unknown,
  snapshot: Pick<Snapshot, 'taskId' | 'attempt' | 'cancelEpoch'>,
): boolean {
  if (!snapshot.taskId || snapshot.attempt === null || snapshot.cancelEpoch === null) return false;
  const prompt = recordValue(promptValue);
  const resolution = recordValue(resolutionValue);
  return resolution.confirmed === true
    && prompt.taskId === snapshot.taskId
    && prompt.attemptCount === snapshot.attempt
    && prompt.cancelEpoch === snapshot.cancelEpoch
    && prompt.attemptKey === `${snapshot.taskId}:${snapshot.attempt}:${snapshot.cancelEpoch}`;
}

function encodeLeaseSnapshot(fenceToken: string, generation: number): string {
  return `v1:${generation}:${sha256(fenceToken)}`;
}

function decodeLeaseSnapshot(value: string | null): { generation: number; tokenHash: string } | null {
  const match = value?.match(/^v1:(\d+):([a-f0-9]{64})$/);
  if (!match) return null;
  const generation = Number(match[1]);
  return Number.isSafeInteger(generation) && generation >= 1
    ? { generation, tokenHash: match[2] }
    : null;
}

function normalizedToken(value: unknown): string {
  return typeof value === 'string'
    ? value.trim().toUpperCase().replace(/[^A-Z0-9_]+/g, '_').slice(0, 80)
    : '';
}

function normalizeOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function sanitizeExternalRef(value: string | undefined, fallbackOrigin: string): string {
  if (!value) return fallbackOrigin;
  const origin = normalizeOrigin(value);
  if (origin) return origin;
  return value.trim().slice(0, 180);
}

function isStableExternalReference(value: string | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  return trimmed.length >= 8
    && trimmed.length <= 180
    && !normalizeOrigin(trimmed)
    && !/\s/.test(trimmed);
}

function dateValue(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function numberValue(value: number | bigint | null): number | null {
  return value === null ? null : Number(value);
}

function rawPreference(json: string | null | undefined, key: string): unknown {
  if (!json) return undefined;
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    return parsed[key];
  } catch {
    return undefined;
  }
}

export function submissionKey(jobKey: string): string {
  return `submit:${jobKey}`;
}

export function stockholmDayKey(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Stockholm',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function effectiveDailySubmitCap(
  preferencesJson: string | null | undefined,
  configuredValue: string | undefined = process.env.NEXUS_DAILY_SUBMIT_CAP,
): number {
  const configuredNumber = configuredValue === undefined ? DEFAULT_DAILY_SUBMIT_CAP : Number(configuredValue);
  const configured = configuredValue === undefined
    ? DEFAULT_DAILY_SUBMIT_CAP
    : Number.isSafeInteger(configuredNumber) && configuredNumber >= 0
      ? Math.min(configuredNumber, DEFAULT_DAILY_SUBMIT_CAP)
      : 0; // explicit malformed configuration must fail closed
  const userValue = rawPreference(preferencesJson, 'daily_apply_cap');
  if (typeof userValue !== 'number' || !Number.isSafeInteger(userValue) || userValue < 0) return configured;
  return Math.min(configured, userValue, DEFAULT_DAILY_SUBMIT_CAP);
}

export class SubmitQuotaUnavailableError extends Error {
  constructor(readonly reason: 'quota_disabled' | 'quota_exceeded') {
    super(reason);
  }
}

export type ReservedSubmitQuota = {
  reservationId: string;
  dayKey: string;
  slot: number;
  cap: number;
  reservedAt: Date;
};

/**
 * Shared browser/email quota primitive. The caller must first perform a write
 * in the same transaction (normally the intent state claim), which serializes
 * SQLite writers before this function counts and occupies a unique daily slot.
 */
export async function reserveDailySubmitQuota(
  tx: Prisma.TransactionClient,
  args: {
    userId: string;
    intentId: string;
    preferencesJson?: string | null;
    now?: Date;
  },
): Promise<ReservedSubmitQuota> {
  const cap = effectiveDailySubmitCap(args.preferencesJson);
  if (cap === 0) throw new SubmitQuotaUnavailableError('quota_disabled');

  const dayKey = stockholmDayKey(args.now);
  const slots = await tx.$queryRaw<Array<{ slot: number | bigint }>>(Prisma.sql`
    SELECT "slot"
    FROM "SubmitQuotaReservation"
    WHERE "user_id" = ${args.userId}
      AND "day_key" = ${dayKey}
      AND "status" IN ('RESERVED', 'COMMITTED', 'POSSIBLY_COMMITTED')
    ORDER BY "slot" ASC
  `);
  const used = new Set(slots.map((row) => Number(row.slot)));
  let slot = 1;
  while (slot <= cap && used.has(slot)) slot += 1;
  if (slot > cap) throw new SubmitQuotaUnavailableError('quota_exceeded');

  const reservationId = randomUUID();
  const reservedAt = args.now ?? new Date();
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "SubmitQuotaReservation" (
      "id", "user_id", "intent_id", "day_key", "slot", "daily_cap",
      "status", "reserved_at", "committed_at"
    ) VALUES (
      ${reservationId}, ${args.userId}, ${args.intentId}, ${dayKey}, ${slot}, ${cap},
      'RESERVED', ${reservedAt}, NULL
    )
  `);
  return { reservationId, dayKey, slot, cap, reservedAt };
}

export function finalSubmitGrantExpiry(issuedAt: Date): Date {
  return new Date(issuedAt.getTime() + FINAL_SUBMIT_GRANT_TTL_MS);
}

const DIGEST_PATTERN = /^(?:[a-f0-9]{64}|[A-Za-z0-9_-]{43})$/;
const WEAK_EVIDENCE_TYPES = new Set([
  'MODEL_CLAIM',
  'GENERAL_TEXT',
  'CONFIRMATION_URL',
  'URL',
  'SCREENSHOT',
  'SINGLE_SCREENSHOT',
]);

/** Classify host evidence. The caller-provided `strength` is intentionally ignored. */
export function classifySubmissionEvidence(
  input: SubmissionEvidenceInput,
  jobKey: string,
  grantId = '',
): ClassifiedSubmissionEvidence {
  const source = normalizedToken(input.source) || 'UNKNOWN';
  const type = normalizedToken(input.type) || 'UNKNOWN';
  const correlationKey = typeof input.correlationKey === 'string' ? input.correlationKey.trim().slice(0, 160) : '';
  const suppliedHash = typeof input.hash === 'string' ? input.hash.trim().replace(/^sha256:/i, '') : '';
  const safeValue = typeof input.value === 'string' && !normalizeOrigin(input.value)
    ? input.value.trim().slice(0, 180)
    : '';
  const contentDigest = DIGEST_PATTERN.test(suppliedHash)
    ? suppliedHash.toLowerCase()
    : safeValue
      ? sha256(safeValue)
      : '';
  const jobBound = correlationKey === jobKey || correlationKey === sha256(jobKey);
  const hostObserved = ['HOST_NETWORK', 'HOST_DOM', 'PORTAL_APPLICATION_LIST', 'GMAIL_API'].includes(source);

  let strength: EvidenceStrength = 'WEAK';
  if (hostObserved && jobBound && contentDigest && !WEAK_EVIDENCE_TYPES.has(type)) {
    if (
      (source === 'HOST_NETWORK' && type === 'SUBMISSION_RECEIPT')
      || (source === 'PORTAL_APPLICATION_LIST' && type === 'PORTAL_APPLICATION_ID')
      || (source === 'GMAIL_API' && type === 'GMAIL_RECEIPT')
    ) {
      strength = 'STRONG';
    } else if (
      (source === 'HOST_DOM' && (type === 'THANK_YOU_PAGE' || type === 'PORTAL_STATUS'))
      || (source === 'HOST_NETWORK' && type === 'SUBMISSION_RESPONSE')
      || (source === 'PORTAL_APPLICATION_LIST' && type === 'PORTAL_STATUS')
    ) {
      strength = 'MEDIUM';
    }
  }

  return {
    source,
    type,
    strength,
    correlationKey: correlationKey || null,
    evidenceHash: sha256(JSON.stringify(canonical({
      grantId,
      jobKey,
      source,
      type,
      correlationKey,
      contentDigest: contentDigest || sha256('missing'),
    }))),
    hostObserved,
  };
}

export function submissionEvidenceQualification(
  evidence: Array<Pick<ClassifiedSubmissionEvidence, 'strength' | 'source' | 'evidenceHash'>>,
): { qualified: boolean; strong: number; independentMedium: number } {
  const unique = new Map(evidence.map((item) => [item.evidenceHash, item]));
  const strong = [...unique.values()].filter((item) => item.strength === 'STRONG').length;
  const independentMedium = new Set(
    [...unique.values()].filter((item) => item.strength === 'MEDIUM').map((item) => item.source),
  ).size;
  return { qualified: strong >= 1 || independentMedium >= 2, strong, independentMedium };
}

async function ensureIntent(jobKey: string, mode: SubmissionMode): Promise<SubmissionIntent> {
  const idempotency_key = submissionKey(jobKey);
  const job = await prisma.job.findUnique({
    where: { id: jobKey },
    select: { user_id: true },
  });
  if (!job?.user_id) throw new Error('SUBMISSION_JOB_OWNER_REQUIRED');
  return prisma.submissionIntent.upsert({
    where: { idempotency_key },
    update: {},
    create: {
      user_id: job.user_id,
      job_key: jobKey,
      idempotency_key,
      mode,
      status: 'PREPARED',
    },
  });
}

async function insertStrongExternalEvidence(
  tx: Prisma.TransactionClient,
  intent: SubmissionIntent,
  externalRef: string,
  grantId?: string,
): Promise<void> {
  const evidenceHash = sha256(`external:${intent.id}:${externalRef}`);
  await tx.$executeRaw(Prisma.sql`
    INSERT OR IGNORE INTO "SubmissionEvidence" (
      "id", "user_id", "intent_id", "grant_id", "evidence_type", "source",
      "strength", "correlation_key", "evidence_hash", "host_observed",
      "reference", "confidence", "raw_snapshot", "collected_at", "created_at"
    ) VALUES (
      ${randomUUID()}, ${intent.user_id}, ${intent.id}, ${grantId ?? null}, 'GMAIL_RECEIPT', 'GMAIL_API',
      'STRONG', ${intent.job_key}, ${evidenceHash}, true,
      ${externalRef.slice(0, 180)}, 1.0, NULL, ${new Date()}, ${new Date()}
    )
  `);
}

async function finalizeVerified(
  intent: SubmissionIntent,
  externalRef?: string,
  evidence?: SubmissionEvidenceInput[],
): Promise<SubmissionIntent> {
  if (!isStableExternalReference(externalRef)) {
    throw new Error('A stable non-URL external receipt is required before VERIFIED');
  }
  return prisma.$transaction(async (tx) => {
    const grants = await tx.$queryRaw<Array<{ id: string; quota_reservation_id: string }>>(Prisma.sql`
      SELECT "id", "quota_reservation_id"
      FROM "SideEffectGrant"
      WHERE "user_id" = ${intent.user_id}
        AND "intent_id" = ${intent.id}
        AND "kind" = 'FINAL_SUBMIT'
        AND "status" IN ('CONSUMED', 'POSSIBLY_COMMITTED')
      ORDER BY "issued_at" DESC
      LIMIT 1
    `);
    const grant = grants[0];
    await insertStrongExternalEvidence(tx, intent, externalRef, grant?.id);
    if (evidence && evidence.length > 0 && grant) {
      await storeGrantEvidence(tx, intent.user_id, intent.id, grant.id, intent.job_key, evidence);
    }
    const claimed = await tx.submissionIntent.updateMany({
      where: { id: intent.id, status: { not: 'VERIFIED' } },
      data: {
        status: 'VERIFIED',
        verified_at: new Date(),
        external_ref: externalRef.slice(0, 180),
        last_error: null,
      },
    });
    const updated = await tx.submissionIntent.findUniqueOrThrow({ where: { id: intent.id } });
    if (claimed.count > 0) {
      if (grant) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE "SideEffectGrant"
          SET "status" = 'VERIFIED', "completed_at" = ${new Date()}
          WHERE "id" = ${grant.id}
        `);
        await tx.$executeRaw(Prisma.sql`
          UPDATE "SubmitQuotaReservation"
          SET "status" = 'COMMITTED', "committed_at" = ${new Date()}
          WHERE "id" = ${grant.quota_reservation_id}
        `);
      }
      await tx.$executeRaw(Prisma.sql`
        UPDATE "SubmitQuotaReservation"
        SET "status" = 'COMMITTED', "committed_at" = ${new Date()}
        WHERE "user_id" = ${intent.user_id}
          AND "intent_id" = ${intent.id}
          AND "status" IN ('RESERVED', 'POSSIBLY_COMMITTED')
      `);
      await tx.jobEvent.create({
        data: {
          job_key: intent.job_key,
          type: JobEventType.SUBMITTED,
          payload: { intent_id: intent.id, mode: intent.mode, external_ref: updated.external_ref },
          source: 'system',
        },
      });
    }
    return updated;
  });
}

/**
 * API/email two-phase boundary. Browser workers use claimSubmit plus
 * confirmSubmittedWithGrant below.
 */
export async function submitWithBoundary(args: {
  jobKey: string;
  mode: SubmissionMode;
  perform: () => Promise<{ externalRef?: string }>;
  verify?: () => Promise<{ landed: boolean; externalRef?: string }>;
  deferExternalVerification?: boolean;
}): Promise<SubmitOutcome> {
  const intent = await ensureIntent(args.jobKey, args.mode);

  if (intent.status === 'VERIFIED') return { status: 'ALREADY_VERIFIED', intent };

  if (['IN_FLIGHT', 'RECOVERING', 'SUBMIT_UNVERIFIED'].includes(intent.status)) {
    if (!args.verify) return { status: 'NEEDS_VERIFICATION', intent };
    const check = await args.verify();
    if (check.landed && check.externalRef) {
      const done = await finalizeVerified(intent, check.externalRef);
      return { status: 'VERIFIED', intent: done, externalRef: done.external_ref ?? undefined };
    }
    if (check.landed) return { status: 'NEEDS_VERIFICATION', intent };
    // A negative/empty verifier is not proof that an earlier external send did
    // not land. Never convert uncertainty into authority to send again.
    return { status: 'NEEDS_VERIFICATION', intent };
  }

  if (args.mode === 'BROWSER_ASSISTED') {
    const committed = await hasResolvedWaitpoint(args.jobKey, WaitpointKind.CONFIRM_SUBMIT);
    if (!committed) return { status: 'BLOCKED_NO_COMMIT', intent };
  }

  const quota = await prisma.$transaction(async (tx) => {
    const claim = await tx.submissionIntent.updateMany({
      where: { id: intent.id, status: { in: ['PREPARED', 'FAILED'] } },
      data: { status: 'IN_FLIGHT', in_flight_at: new Date(), last_error: null },
    });
    if (claim.count !== 1) return null;
    const user = await tx.user.findUnique({
      where: { id: intent.user_id },
      select: { preferences_json: true },
    });
    if (!user) throw new Error('SUBMISSION_USER_REQUIRED');
    return reserveDailySubmitQuota(tx, {
      userId: intent.user_id,
      intentId: intent.id,
      preferencesJson: user.preferences_json,
    });
  });
  if (!quota) {
    const fresh = await prisma.submissionIntent.findUniqueOrThrow({ where: { id: intent.id } });
    if (fresh.status === 'VERIFIED') return { status: 'ALREADY_VERIFIED', intent: fresh };
    return { status: 'NEEDS_VERIFICATION', intent: fresh };
  }

  try {
    const result = await args.perform();
    if (args.deferExternalVerification || !result.externalRef) {
      const pending = await prisma.$transaction(async (tx) => {
        const updated = await tx.submissionIntent.update({
          where: { id: intent.id },
          data: {
            status: 'SUBMIT_UNVERIFIED',
            external_ref: result.externalRef?.slice(0, 180) ?? intent.external_ref,
            last_error: result.externalRef ? null : 'No qualifying provider acknowledgement',
          },
        });
        await tx.$executeRaw(Prisma.sql`
          UPDATE "SubmitQuotaReservation"
          SET "status" = 'POSSIBLY_COMMITTED', "committed_at" = ${new Date()}
          WHERE "id" = ${quota.reservationId} AND "status" = 'RESERVED'
        `);
        return updated;
      });
      await recordEvent({
        jobKey: args.jobKey,
        type: JobEventType.WORKER_STEP,
        payload: {
          step: 'Ansökan skickad - väntar på arbetsgivarens kvittens',
          intent_id: intent.id,
          mode: intent.mode,
          external_ref: pending.external_ref,
        },
        source: 'system',
      });
      return { status: 'SUBMIT_UNVERIFIED', intent: pending, externalRef: pending.external_ref ?? undefined };
    }
    const done = await finalizeVerified(intent, result.externalRef);
    return { status: 'VERIFIED', intent: done, externalRef: done.external_ref ?? undefined };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await prisma.$transaction(async (tx) => {
      await tx.submissionIntent.updateMany({
        where: { id: intent.id, status: 'IN_FLIGHT' },
        data: { status: 'SUBMIT_UNVERIFIED', last_error: message },
      });
      await tx.$executeRaw(Prisma.sql`
        UPDATE "SubmitQuotaReservation"
        SET "status" = 'POSSIBLY_COMMITTED', "committed_at" = ${new Date()}
        WHERE "id" = ${quota.reservationId} AND "status" = 'RESERVED'
      `);
    });
    await recordEvent({
      jobKey: args.jobKey,
      type: JobEventType.ERROR,
      payload: { stage: 'submission', intent_id: intent.id, error: message },
      source: 'system',
    });
    throw error;
  }
}

async function buildSnapshot(
  tx: Prisma.TransactionClient,
  jobKey: string,
  mode: SubmissionMode,
  binding: ClaimSubmitBinding,
): Promise<{
  snapshot: Snapshot;
  preferencesJson: string | null;
  autoSubmit: boolean;
  taskMode: string | null;
  intent: SubmissionIntent;
}> {
  const job = await tx.job.findUnique({
    where: { id: jobKey },
    select: {
      id: true,
      user_id: true,
      title: true,
      company: true,
      description: true,
      url: true,
      apply_target: true,
      content_hash: true,
    },
  });
  if (!job || (binding.userId && binding.userId !== job.user_id)) throw new ClaimAbort('stale_snapshot');

  const user = await tx.user.findUnique({
    where: { id: job.user_id },
    select: {
      preferences_json: true,
      name: true,
      email: true,
      cv_text: true,
      cv_file: true,
      cv_filename: true,
      cv_mime: true,
    },
  });
  if (!user) throw new ClaimAbort('stale_snapshot');
  const applicationDocument = await tx.application.findFirst({
    where: { user_id: job.user_id, job_id: jobKey },
    orderBy: { timestamp: 'desc' },
    select: { cover_letter: true, critique_json: true },
  });

  const task = binding.taskId
    ? await tx.applyTask.findFirst({
        where: { id: binding.taskId, job_id: jobKey, status: 'BROWSER_RUNNING' },
        include: { applyRun: { select: { mode: true, settings_json: true } } },
      })
    : await tx.applyTask.findFirst({
        where: { job_id: jobKey, status: 'BROWSER_RUNNING' },
        orderBy: { updated_at: 'desc' },
        include: { applyRun: { select: { mode: true, settings_json: true } } },
      });
  if (binding.taskId && !task) throw new ClaimAbort('stale_snapshot');
  if (task?.lease_until && task.lease_until.getTime() <= Date.now()) throw new ClaimAbort('stale_snapshot');
  if (binding.attempt !== undefined && task?.attempt_count !== binding.attempt) throw new ClaimAbort('stale_snapshot');
  if (binding.workerId && task?.worker_id !== binding.workerId) throw new ClaimAbort('stale_snapshot');
  if (binding.cancelEpoch !== undefined && task?.cancel_epoch !== binding.cancelEpoch) {
    throw new ClaimAbort('stale_snapshot');
  }

  if (!task
    || !binding.leaseToken
    || !binding.browserFence
    || !Number.isSafeInteger(binding.browserLeaseGeneration)
    || Number(binding.browserLeaseGeneration) < 1) throw new ClaimAbort('stale_snapshot');
  const browserLease = await tx.browserLease.findFirst({
    where: {
      id: binding.browserFence,
      user_id: job.user_id,
      owner_task_id: task.id,
      status: 'ACTIVE',
    },
    select: { id: true, fence_token: true, generation: true, lease_until: true },
  });
  if (!browserLease
    || browserLease.fence_token !== binding.leaseToken
    || browserLease.generation !== binding.browserLeaseGeneration
    || browserLease.lease_until.getTime() <= Date.now()) throw new ClaimAbort('stale_snapshot');
  const fenceSnapshot = browserLease.id;
  const fenceGeneration = browserLease.generation;

  const derivedOrigin = normalizeOrigin(binding.origin)
    ?? normalizeOrigin(job.apply_target)
    ?? normalizeOrigin(job.url);
  if (!derivedOrigin) throw new ClaimAbort('invalid_origin');

  const prefs = parsePreferences(user.preferences_json);
  const autoSubmit = prefs.auto_submit === true;
  const autonomyPolicy = getAutonomyPolicy(prefs);
  const policyHash = autonomyPolicyHash(autonomyPolicy);
  const factHash = hashVerifiedCandidateSnapshot(await verifiedCandidateSnapshot(job.user_id));
  const jobHash = jobSnapshotHash({
    id: job.id,
    title: job.title,
    company: job.company,
    description: job.description,
    url: job.url,
    applyTarget: job.apply_target,
    contentHash: job.content_hash,
  });
  const currentCv = await resolveCurrentCvUpload(
    tx,
    { ...user, id: job.user_id },
    job,
    factHash,
  );
  const documentHash = submissionDocumentHash({
    cvFile: user.cv_file,
    cvText: user.cv_text,
    cvUploadDocumentHash: currentCv?.documentHash,
    coverLetter: applicationDocument?.cover_letter,
    coverLetterAuditJson: applicationDocument?.critique_json,
  });
  if (binding.policyHash && binding.policyHash !== policyHash) throw new ClaimAbort('stale_snapshot');
  if (binding.factHash && binding.factHash !== factHash) throw new ClaimAbort('stale_snapshot');
  if (binding.documentHash && binding.documentHash !== documentHash) throw new ClaimAbort('stale_snapshot');

  const intent = await tx.submissionIntent.upsert({
    where: { idempotency_key: submissionKey(jobKey) },
    update: {},
    create: {
      user_id: job.user_id,
      job_key: jobKey,
      idempotency_key: submissionKey(jobKey),
      mode,
      status: 'PREPARED',
    },
  });

  return {
    intent,
    preferencesJson: user.preferences_json,
    autoSubmit,
    taskMode: task?.applyRun.mode ?? null,
    snapshot: {
      userId: job.user_id,
      jobKey,
      taskId: task?.id ?? null,
      attempt: task?.attempt_count ?? null,
      workerId: task?.worker_id ?? null,
      leaseSnapshot: encodeLeaseSnapshot(browserLease.fence_token, browserLease.generation),
      fenceSnapshot,
      fenceGeneration,
      cancelEpoch: task.cancel_epoch,
      policyHash,
      factHash,
      jobHash,
      documentHash,
      origin: derivedOrigin,
    },
  };
}

/**
 * Atomically creates the intent, reserves one Stockholm-day quota slot and
 * consumes one FINAL_SUBMIT grant before the browser is allowed to click.
 */
export async function claimSubmit(
  jobKey: string,
  mode: SubmissionMode,
  binding: ClaimSubmitBinding = {},
): Promise<ClaimResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      const built = await buildSnapshot(tx, jobKey, mode, binding);
      const { intent, snapshot } = built;
      const autonomyPolicy = getAutonomyPolicy(parsePreferences(built.preferencesJson));
      if (intent.status === 'VERIFIED') return { ok: false, reason: 'already_verified' } as const;
      if (['IN_FLIGHT', 'RECOVERING', 'SUBMIT_UNVERIFIED'].includes(intent.status)) {
        return { ok: false, reason: 'in_flight' } as const;
      }

      // Version-bound global consent is required for any FINAL_SUBMIT action,
      // regardless of whether the per-job CONFIRM_SUBMIT waitpoint was resolved.
      if (!canPerformRight(autonomyPolicy, 'submit')) {
        return { ok: false, reason: 'autonomy_submit_not_consented' } as const;
      }

      const submitWaitpoints = await tx.waitpoint.findMany({
        where: {
          user_id: snapshot.userId,
          job_key: jobKey,
          kind: WaitpointKind.CONFIRM_SUBMIT,
          status: 'RESOLVED',
        },
        orderBy: { resolved_at: 'desc' },
        take: 20,
        select: { prompt: true, resolution: true },
      });
      const humanCommit = submitWaitpoints.some((waitpoint) =>
        isExactSubmitWaitpointBinding(waitpoint.prompt, waitpoint.resolution, snapshot),
      );
      if (mode === 'HUMAN_ONLY' || (mode === 'BROWSER_ASSISTED' && !humanCommit)) {
        return { ok: false, reason: 'no_commit' } as const;
      }
      if (mode === 'API_AUTO' && !built.autoSubmit && !humanCommit) {
        return { ok: false, reason: 'no_commit' } as const;
      }

      const cap = effectiveDailySubmitCap(built.preferencesJson);
      if (cap === 0) return { ok: false, reason: 'quota_disabled' } as const;

      // This conditional write obtains SQLite's writer lock before counting and
      // reserving a daily slot, so concurrent jobs cannot overbook the cap.
      const claimed = await tx.submissionIntent.updateMany({
        where: { id: intent.id, status: { in: ['PREPARED', 'FAILED'] } },
        data: { status: 'IN_FLIGHT', in_flight_at: new Date(), last_error: null },
      });
      if (claimed.count === 0) throw new ClaimAbort('in_flight');

      const grantId = randomUUID();
      const token = randomBytes(32).toString('base64url');
      const tokenHash = sha256(token);
      const issuedAt = new Date();
      const expiresAt = finalSubmitGrantExpiry(issuedAt);
      let quota: ReservedSubmitQuota;
      try {
        quota = await reserveDailySubmitQuota(tx, {
          userId: snapshot.userId,
          intentId: intent.id,
          preferencesJson: built.preferencesJson,
          now: issuedAt,
        });
      } catch (error) {
        if (error instanceof SubmitQuotaUnavailableError) throw new ClaimAbort(error.reason);
        throw error;
      }
      const { reservationId, dayKey, slot } = quota;
      const snapshotHash = hashSnapshot({ ...snapshot, quota: { reservationId, dayKey, slot, cap } });
      const effectKey = hashSnapshot({ kind: 'FINAL_SUBMIT', grantId, intentId: intent.id });
      const targetHash = snapshot.documentHash ?? snapshotHash;
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "SideEffectGrant" (
          "id", "user_id", "intent_id", "quota_reservation_id", "effect_key",
          "target_ref", "target_hash", "consent_version", "token_hash",
          "kind", "status", "job_key", "task_id", "attempt", "worker_id",
          "lease_snapshot", "fence_snapshot", "cancel_epoch", "policy_hash",
          "fact_hash", "job_hash", "document_hash", "origin", "snapshot_hash", "ttl_ms",
          "issued_at", "expires_at", "consumed_at", "completed_at"
        ) VALUES (
          ${grantId}, ${snapshot.userId}, ${intent.id}, ${reservationId}, ${effectKey},
          ${snapshot.origin}, ${targetHash}, 'nexus-autonomy-v1', ${tokenHash},
          'FINAL_SUBMIT', 'CONSUMED', ${jobKey}, ${snapshot.taskId}, ${snapshot.attempt}, ${snapshot.workerId},
          ${snapshot.leaseSnapshot}, ${snapshot.fenceSnapshot}, ${snapshot.cancelEpoch}, ${snapshot.policyHash},
          ${snapshot.factHash}, ${snapshot.jobHash}, ${snapshot.documentHash}, ${snapshot.origin}, ${snapshotHash}, ${FINAL_SUBMIT_GRANT_TTL_MS},
          ${issuedAt}, ${expiresAt}, ${issuedAt}, NULL
        )
      `);

      const claimedIntent = await tx.submissionIntent.findUniqueOrThrow({ where: { id: intent.id } });
      return {
        ok: true,
        intent: claimedIntent,
        intentId: claimedIntent.id,
        grant: {
          token,
          kind: 'FINAL_SUBMIT',
          grantId,
          intentId: claimedIntent.id,
          userId: snapshot.userId,
          jobKey,
          ...(snapshot.taskId ? { taskId: snapshot.taskId } : {}),
          ...(snapshot.attempt !== null ? { attempt: snapshot.attempt } : {}),
          workerId: snapshot.workerId,
          leaseSnapshot: snapshot.leaseSnapshot,
          fenceSnapshot: snapshot.fenceSnapshot,
          fenceGeneration: snapshot.fenceGeneration,
          cancelEpoch: snapshot.cancelEpoch,
          policyHash: snapshot.policyHash,
          factHash: snapshot.factHash,
          jobHash: snapshot.jobHash,
          documentHash: snapshot.documentHash,
          snapshotHash,
          quotaReservationId: reservationId,
          dayKey,
          slot,
          cap,
          origin: snapshot.origin,
          ttlMs: FINAL_SUBMIT_GRANT_TTL_MS,
          issuedAt: issuedAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
        },
      };
    }, { timeout: 20_000, maxWait: 10_000 });
  } catch (error) {
    if (error instanceof ClaimAbort) return { ok: false, reason: error.reason };
    throw error;
  }
}

async function taskRunIds(tx: Prisma.TransactionClient, jobKey: string): Promise<string[]> {
  const tasks = await tx.applyTask.findMany({
    where: { job_id: jobKey },
    select: { apply_run_id: true },
  });
  return [...new Set(tasks.map((task) => task.apply_run_id))];
}

async function markPossiblyCommitted(
  tx: Prisma.TransactionClient,
  args: { jobKey: string; intent?: SubmissionIntent; grant?: GrantRow; reason: string },
): Promise<string[]> {
  // A malformed replay must never downgrade an already evidence-backed commit.
  if (args.intent?.status === 'VERIFIED') return taskRunIds(tx, args.jobKey);
  if (args.intent && args.intent.status !== 'VERIFIED') {
    await tx.submissionIntent.updateMany({
      where: { id: args.intent.id, status: { not: 'VERIFIED' } },
      data: { status: 'SUBMIT_UNVERIFIED', last_error: args.reason },
    });
  }
  if (args.grant && args.grant.status !== 'VERIFIED') {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "SideEffectGrant"
      SET "status" = 'POSSIBLY_COMMITTED', "completed_at" = ${new Date()}
      WHERE "id" = ${args.grant.id} AND "status" <> 'VERIFIED'
    `);
    await tx.$executeRaw(Prisma.sql`
      UPDATE "SubmitQuotaReservation"
      SET "status" = 'POSSIBLY_COMMITTED', "committed_at" = ${new Date()}
      WHERE "id" = ${args.grant.quota_reservation_id} AND "status" <> 'COMMITTED'
    `);
  }
  await tx.job.updateMany({
    where: { id: args.jobKey, status: { notIn: ['REJECTED', 'DISCARDED'] } },
    data: { status: 'SUBMIT_UNVERIFIED', last_error: args.reason },
  });
  const application = await tx.application.findFirst({
    where: { job_id: args.jobKey },
    orderBy: { timestamp: 'desc' },
    select: { id: true },
  });
  if (application) {
    await tx.application.update({ where: { id: application.id }, data: { status: 'SUBMIT_UNVERIFIED' } });
  }
  const runIds = await taskRunIds(tx, args.jobKey);
  await tx.applyTask.updateMany({
    where: { job_id: args.jobKey, status: { notIn: ['SUBMITTED_VERIFIED', 'SKIPPED'] } },
    data: {
      status: 'SUBMIT_UNVERIFIED',
      phase: 'SUBMIT_UNVERIFIED',
      lease_until: null,
      worker_id: null,
      next_attempt_at: null,
      last_error: args.reason,
    },
  });
  return runIds;
}

async function validateGrantSnapshot(
  tx: Prisma.TransactionClient,
  grant: GrantRow,
  externalRef?: string,
): Promise<boolean> {
  const quotaRows = await tx.$queryRaw<QuotaRow[]>(Prisma.sql`
    SELECT "id", "user_id", "intent_id", "day_key", "slot", "daily_cap", "status"
    FROM "SubmitQuotaReservation"
    WHERE "id" = ${grant.quota_reservation_id}
    LIMIT 1
  `);
  const quota = quotaRows[0];
  if (
    !quota
    || quota.user_id !== grant.user_id
    || quota.intent_id !== grant.intent_id
    || !['RESERVED', 'POSSIBLY_COMMITTED', 'COMMITTED'].includes(quota.status)
  ) return false;

  const reconstructedSnapshotHash = hashSnapshot({
    userId: grant.user_id,
    jobKey: grant.job_key,
    taskId: grant.task_id,
    attempt: numberValue(grant.attempt),
    workerId: grant.worker_id,
    leaseSnapshot: grant.lease_snapshot,
    fenceSnapshot: grant.fence_snapshot,
    fenceGeneration: decodeLeaseSnapshot(grant.lease_snapshot)?.generation ?? null,
    cancelEpoch: numberValue(grant.cancel_epoch),
    policyHash: grant.policy_hash,
    factHash: grant.fact_hash,
    jobHash: grant.job_hash ?? '',
    documentHash: grant.document_hash,
    origin: grant.origin,
    quota: {
      reservationId: quota.id,
      dayKey: quota.day_key,
      slot: Number(quota.slot),
      cap: Number(quota.daily_cap),
    },
  });
  if (reconstructedSnapshotHash !== grant.snapshot_hash) return false;

  const job = await tx.job.findFirst({
    where: { id: grant.job_key, user_id: grant.user_id },
    select: {
      id: true,
      user_id: true,
      title: true,
      company: true,
      description: true,
      url: true,
      apply_target: true,
      content_hash: true,
    },
  });
  if (!job) return false;
  if (
    !grant.job_hash
    || grant.job_hash !== jobSnapshotHash({
      id: job.id,
      title: job.title,
      company: job.company,
      description: job.description,
      url: job.url,
      applyTarget: job.apply_target,
      contentHash: job.content_hash,
    })
  ) return false;
  const user = await tx.user.findUnique({
    where: { id: grant.user_id },
    select: {
      preferences_json: true,
      name: true,
      email: true,
      cv_text: true,
      cv_file: true,
      cv_filename: true,
      cv_mime: true,
    },
  });
  if (!user) return false;
  const applicationDocument = await tx.application.findFirst({
    where: { user_id: grant.user_id, job_id: grant.job_key },
    orderBy: { timestamp: 'desc' },
    select: { cover_letter: true, critique_json: true },
  });

  const task = grant.task_id
    ? await tx.applyTask.findFirst({
        where: { id: grant.task_id, job_id: grant.job_key },
        include: { applyRun: { select: { mode: true, settings_json: true } } },
      })
    : null;
  if (grant.task_id && !task) return false;
  if (task && grant.attempt !== null && task.attempt_count !== numberValue(grant.attempt)) return false;
  if (task && task.cancel_epoch !== numberValue(grant.cancel_epoch)) return false;
  if (task && grant.worker_id && task.worker_id !== grant.worker_id && task.status !== 'SUBMITTED_VERIFIED') return false;
  if (task?.lease_until && grant.status === 'CONSUMED' && task.lease_until.getTime() <= Date.now()) return false;

  const encodedLease = decodeLeaseSnapshot(grant.lease_snapshot);
  if (!task || !grant.fence_snapshot || !encodedLease) return false;
  const browserLease = await tx.browserLease.findFirst({
    where: {
      id: grant.fence_snapshot,
      user_id: grant.user_id,
      owner_task_id: task.id,
      status: 'ACTIVE',
    },
    select: { id: true, fence_token: true, generation: true, lease_until: true },
  });
  if (!browserLease
    || browserLease.lease_until.getTime() <= Date.now()
    || browserLease.generation !== encodedLease.generation
    || encodeLeaseSnapshot(browserLease.fence_token, browserLease.generation) !== grant.lease_snapshot) return false;

  const prefs = parsePreferences(user.preferences_json);
  const autonomyPolicy = getAutonomyPolicy(prefs);
  const policyHash = autonomyPolicyHash(autonomyPolicy);
  if (policyHash !== grant.policy_hash) return false;
  const factHash = hashVerifiedCandidateSnapshot(await verifiedCandidateSnapshot(grant.user_id));
  if (factHash !== grant.fact_hash) return false;
  const currentCv = await resolveCurrentCvUpload(
    tx,
    { ...user, id: grant.user_id },
    job,
    factHash,
  );
  if (submissionDocumentHash({
    cvFile: user.cv_file,
    cvText: user.cv_text,
    cvUploadDocumentHash: currentCv?.documentHash,
    coverLetter: applicationDocument?.cover_letter,
    coverLetterAuditJson: applicationDocument?.critique_json,
  }) !== grant.document_hash) return false;

  const externalOrigin = normalizeOrigin(externalRef);
  if (externalOrigin && externalOrigin !== grant.origin) return false;
  const consumedAt = dateValue(grant.consumed_at);
  const expiresAt = dateValue(grant.expires_at);
  return Number.isFinite(consumedAt.getTime())
    && Number.isFinite(expiresAt.getTime())
    && consumedAt.getTime() <= expiresAt.getTime()
    && (grant.status !== 'CONSUMED' || Date.now() <= expiresAt.getTime())
    && Number(grant.ttl_ms) <= FINAL_SUBMIT_GRANT_TTL_MS;
}

async function storeGrantEvidence(
  tx: Prisma.TransactionClient,
  userId: string,
  intentId: string,
  grantId: string,
  jobKey: string,
  evidence: SubmissionEvidenceInput[],
): Promise<ClassifiedSubmissionEvidence[]> {
  const classified = evidence.slice(0, 12).map((item) => classifySubmissionEvidence(item, jobKey, grantId));
  for (const item of classified) {
    await tx.$executeRaw(Prisma.sql`
      INSERT OR IGNORE INTO "SubmissionEvidence" (
        "id", "user_id", "intent_id", "grant_id", "evidence_type", "source",
        "strength", "correlation_key", "evidence_hash", "host_observed",
        "reference", "confidence", "raw_snapshot", "collected_at", "created_at"
      ) VALUES (
        ${randomUUID()}, ${userId}, ${intentId}, ${grantId}, ${item.type}, ${item.source},
        ${item.strength}, ${item.correlationKey}, ${item.evidenceHash}, ${item.hostObserved},
        NULL, ${item.strength === 'STRONG' ? 1 : item.strength === 'MEDIUM' ? 0.7 : 0},
        NULL, ${new Date()}, ${new Date()}
      )
    `);
  }
  return tx.$queryRaw<ClassifiedSubmissionEvidence[]>(Prisma.sql`
    SELECT
      "source",
      "evidence_type" AS "type",
      "strength",
      "correlation_key" AS "correlationKey",
      "evidence_hash" AS "evidenceHash",
      "host_observed" AS "hostObserved"
    FROM "SubmissionEvidence"
    WHERE "user_id" = ${userId} AND "intent_id" = ${intentId} AND "grant_id" = ${grantId}
  `);
}

/**
 * Complete a browser submission. This never creates an intent or grant. Missing
 * authorization or weak evidence parks the job as SUBMIT_UNVERIFIED and returns
 * a conflict to the route.
 */
export async function confirmSubmittedWithGrant(args: {
  jobKey: string;
  intentId?: string;
  grantToken?: string;
  externalRef?: string;
  evidence?: SubmissionEvidenceInput[];
}): Promise<ConfirmGrantResult> {
  return prisma.$transaction(async (tx) => {
    const intent = await tx.submissionIntent.findUnique({
      where: { idempotency_key: submissionKey(args.jobKey) },
    });
    if (!intent) {
      const applyRunIds = await markPossiblyCommitted(tx, {
        jobKey: args.jobKey,
        reason: 'submitted callback rejected: no pre-existing submission intent',
      });
      return { ok: false, reason: 'no_intent', applyRunIds };
    }
    if (args.intentId && args.intentId !== intent.id) {
      const applyRunIds = await markPossiblyCommitted(tx, {
        jobKey: args.jobKey,
        intent,
        reason: 'submitted callback rejected: intent snapshot mismatch',
      });
      return { ok: false, reason: 'intent_mismatch', intent, applyRunIds };
    }

    const tokenHash = args.grantToken ? sha256(args.grantToken) : '';
    const grants = tokenHash
      ? await tx.$queryRaw<GrantRow[]>(Prisma.sql`
          SELECT * FROM "SideEffectGrant"
          WHERE "user_id" = ${intent.user_id}
            AND "intent_id" = ${intent.id}
            AND "job_key" = ${args.jobKey}
            AND "token_hash" = ${tokenHash}
            AND "kind" = 'FINAL_SUBMIT'
          LIMIT 1
        `)
      : [];
    const grant = grants[0];
    if (!grant) {
      const applyRunIds = await markPossiblyCommitted(tx, {
        jobKey: args.jobKey,
        intent,
        reason: 'submitted callback rejected: FINAL_SUBMIT grant missing',
      });
      return { ok: false, reason: 'grant_missing', intent, applyRunIds };
    }
    if (!['CONSUMED', 'POSSIBLY_COMMITTED', 'VERIFIED'].includes(grant.status)) {
      const applyRunIds = await markPossiblyCommitted(tx, {
        jobKey: args.jobKey,
        intent,
        grant,
        reason: 'submitted callback rejected: FINAL_SUBMIT grant was not consumed',
      });
      return { ok: false, reason: 'grant_not_consumed', intent, applyRunIds };
    }

    // Idempotent replay: once both durable rows are VERIFIED, the original
    // qualifying evidence is authoritative even if profile/lease state changed.
    if (intent.status === 'VERIFIED' && grant.status === 'VERIFIED') {
      const stored = await storeGrantEvidence(
        tx,
        intent.user_id,
        intent.id,
        grant.id,
        args.jobKey,
        args.evidence ?? [],
      );
      const qualification = submissionEvidenceQualification(stored);
      if (!qualification.qualified) {
        return { ok: false, reason: 'evidence_not_qualified', intent, applyRunIds: [] };
      }
      return {
        ok: true,
        intent,
        applyRunIds: [],
        evidence: { strong: qualification.strong, independentMedium: qualification.independentMedium },
      };
    }

    const snapshotValid = await validateGrantSnapshot(tx, grant, args.externalRef);
    if (!snapshotValid) {
      const applyRunIds = await markPossiblyCommitted(tx, {
        jobKey: args.jobKey,
        intent,
        grant,
        reason: 'submitted callback rejected: authorization snapshot changed',
      });
      return { ok: false, reason: 'grant_snapshot_mismatch', intent, applyRunIds };
    }

    const stored = await storeGrantEvidence(
      tx,
      intent.user_id,
      intent.id,
      grant.id,
      args.jobKey,
      args.evidence ?? [],
    );
    const qualification = submissionEvidenceQualification(stored);
    if (!qualification.qualified) {
      const applyRunIds = await markPossiblyCommitted(tx, {
        jobKey: args.jobKey,
        intent,
        grant,
        reason: 'submit may have committed but host evidence is not qualified',
      });
      const pending = await tx.submissionIntent.findUniqueOrThrow({ where: { id: intent.id } });
      return { ok: false, reason: 'evidence_not_qualified', intent: pending, applyRunIds };
    }

    const externalRef = sanitizeExternalRef(args.externalRef, grant.origin);
    const updatedCount = await tx.submissionIntent.updateMany({
      where: { id: intent.id, status: { in: ['IN_FLIGHT', 'SUBMIT_UNVERIFIED'] } },
      data: { status: 'VERIFIED', verified_at: new Date(), external_ref: externalRef, last_error: null },
    });
    if (updatedCount.count === 0) {
      const applyRunIds = await markPossiblyCommitted(tx, {
        jobKey: args.jobKey,
        intent,
        grant,
        reason: 'submit evidence arrived from an invalid intent state',
      });
      return { ok: false, reason: 'grant_snapshot_mismatch', intent, applyRunIds };
    }

    await tx.$executeRaw(Prisma.sql`
      UPDATE "SideEffectGrant"
      SET "status" = 'VERIFIED', "completed_at" = ${new Date()}
      WHERE "id" = ${grant.id} AND "status" IN ('CONSUMED', 'POSSIBLY_COMMITTED')
    `);
    await tx.$executeRaw(Prisma.sql`
      UPDATE "SubmitQuotaReservation"
      SET "status" = 'COMMITTED', "committed_at" = ${new Date()}
      WHERE "id" = ${grant.quota_reservation_id}
    `);
    await tx.job.updateMany({
      where: { id: args.jobKey, status: { notIn: ['REJECTED', 'DISCARDED'] } },
      data: { status: 'APPLIED', last_error: null, retry_count: 0, next_retry_at: null },
    });
    const application = await tx.application.findFirst({
      where: { job_id: args.jobKey },
      orderBy: { timestamp: 'desc' },
      select: { id: true },
    });
    if (application) {
      await tx.application.update({ where: { id: application.id }, data: { status: 'SUBMITTED' } });
    }
    const applyRunIds = await taskRunIds(tx, args.jobKey);
    await tx.applyTask.updateMany({
      where: { job_id: args.jobKey, status: { notIn: ['SUBMITTED_VERIFIED', 'SKIPPED'] } },
      data: {
        status: 'SUBMITTED_VERIFIED',
        phase: 'SUBMITTED_VERIFIED',
        lease_until: null,
        worker_id: null,
        next_attempt_at: null,
        last_error: null,
      },
    });
    await tx.jobEvent.create({
      data: {
        job_key: args.jobKey,
        type: JobEventType.SUBMITTED,
        payload: {
          intent_id: intent.id,
          grant_id: grant.id,
          mode: intent.mode,
          external_ref: externalRef,
          evidence: { strong: qualification.strong, independent_medium: qualification.independentMedium },
        },
        source: 'host',
      },
    });
    const verified = await tx.submissionIntent.findUniqueOrThrow({ where: { id: intent.id } });
    return {
      ok: true,
      intent: verified,
      applyRunIds,
      evidence: { strong: qualification.strong, independentMedium: qualification.independentMedium },
    };
  }, { timeout: 20_000, maxWait: 10_000 });
}

/** Legacy helper: still fail-closed and requires an existing consumed grant. */
export async function confirmSubmitted(jobKey: string, externalRef?: string): Promise<SubmissionIntent> {
  const intent = await prisma.submissionIntent.findUnique({
    where: { idempotency_key: submissionKey(jobKey) },
  });
  if (!intent) throw new Error('No submission intent to confirm');
  if (intent.status === 'VERIFIED') return intent;
  if (!externalRef) throw new Error('Qualifying external evidence is required before VERIFIED');
  return finalizeVerified(intent, externalRef);
}

/**
 * A later external truth source (currently Gmail) may verify only an existing
 * intent. It can never manufacture authorization after a browser/model click.
 */
export async function confirmSubmittedFromExternal(
  jobKey: string,
  externalRef?: string,
  evidence?: SubmissionEvidenceInput[],
  _mode: SubmissionMode = 'BROWSER_ASSISTED',
): Promise<SubmissionIntent> {
  void _mode; // retained for source compatibility; external evidence never changes the stored mode
  const intent = await prisma.submissionIntent.findUnique({
    where: { idempotency_key: submissionKey(jobKey) },
  });
  if (!intent) throw new Error('No pre-existing submission intent to verify');
  if (intent.status === 'VERIFIED') return intent;
  if (!externalRef) throw new Error('Qualifying external evidence is required before VERIFIED');
  return finalizeVerified(intent, externalRef, evidence);
}

/**
 * The browser dispatched a final submit and the portal responded with an
 * email-verification gate (e.g. Teamtailor `.../email_verification_needed`).
 * The consumed FINAL_SUBMIT grant is kept, but the worker must not wait inside
 * the 45-second grant window. Park the task as a BLOCKED_HUMAN inbox
 * verification waitpoint and transition the intent to SUBMIT_UNVERIFIED so the
 * only possible continuation is a later Gmail-verified `confirmSubmittedFromExternal`.
 */
export async function markSubmissionNeedsInboxVerification(args: {
  jobKey: string;
  grantToken?: string;
  intentId?: string;
  taskId?: string;
  reason?: string;
  externalRef?: string;
}): Promise<{ ok: true; waitpointId: string; applyRunIds: string[] } | { ok: false; reason: string }> {
  try {
    return await prisma.$transaction(async (tx) => {
      const intent = await tx.submissionIntent.findUnique({
        where: { idempotency_key: submissionKey(args.jobKey) },
      });
      if (!intent) return { ok: false, reason: 'no_intent' };
      if (args.intentId && args.intentId !== intent.id) {
        return { ok: false, reason: 'intent_mismatch' };
      }

      const tokenHash = args.grantToken ? sha256(args.grantToken) : '';
      const grants = tokenHash
        ? await tx.$queryRaw<GrantRow[]>(Prisma.sql`
            SELECT * FROM "SideEffectGrant"
            WHERE "user_id" = ${intent.user_id}
              AND "intent_id" = ${intent.id}
              AND "job_key" = ${args.jobKey}
              AND "token_hash" = ${tokenHash}
              AND "kind" = 'FINAL_SUBMIT'
            LIMIT 1
          `)
        : [];
      const grant = grants[0];
      if (!grant) return { ok: false, reason: 'grant_missing' };
      if (!['CONSUMED', 'POSSIBLY_COMMITTED', 'VERIFIED'].includes(grant.status)) {
        return { ok: false, reason: 'grant_not_consumed' };
      }

      const now = new Date();
      await tx.submissionIntent.updateMany({
        where: { id: intent.id, status: { not: 'VERIFIED' } },
        data: { status: 'SUBMIT_UNVERIFIED', last_error: args.reason ?? 'email_verification_needed' },
      });
      await tx.$executeRaw(Prisma.sql`
        UPDATE "SideEffectGrant"
        SET "status" = 'POSSIBLY_COMMITTED', "completed_at" = ${now}
        WHERE "id" = ${grant.id} AND "status" <> 'VERIFIED'
      `);
      await tx.$executeRaw(Prisma.sql`
        UPDATE "SubmitQuotaReservation"
        SET "status" = 'POSSIBLY_COMMITTED', "committed_at" = ${now}
        WHERE "id" = ${grant.quota_reservation_id} AND "status" <> 'COMMITTED'
      `);

      await tx.job.updateMany({
        where: { id: args.jobKey, user_id: intent.user_id, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
        data: { status: 'APPROVED', last_error: args.reason ?? 'email_verification_needed' },
      });
      const application = await tx.application.findFirst({
        where: { user_id: intent.user_id, job_id: args.jobKey },
        orderBy: { timestamp: 'desc' },
        select: { id: true },
      });
      if (application) {
        await tx.application.updateMany({
          where: { id: application.id, status: { not: 'SUBMITTED' } },
          data: { status: 'SUBMIT_UNVERIFIED' },
        });
      }

      const taskWhere = args.taskId
        ? { id: args.taskId, job_id: args.jobKey, user_id: intent.user_id }
        : { job_id: args.jobKey, user_id: intent.user_id, status: { notIn: ['SUBMITTED_VERIFIED', 'SKIPPED'] } };
      const resumeAt = new Date(Date.now() + 10_000);
      await tx.applyTask.updateMany({
        where: taskWhere,
        data: {
          status: 'QUEUED',
          phase: 'INBOX_VERIFICATION_FOUND',
          lease_until: null,
          worker_id: null,
          next_attempt_at: resumeAt,
          last_error: args.reason ?? 'email_verification_needed',
        },
      });

      const applyRunIds = await taskRunIds(tx, args.jobKey);

      const verificationLabel = 'Verifieringskod eller magic link från e-post/SMS';
      const resumeAttemptCount = args.taskId ? 1 : null;
      const prompt = {
        summary: 'Ansökan skickades, men portalen kräver e-postverifiering. Workern försöker automatiskt hitta verifieringslänken i Gmail och slutföra ansökan. Om den misslyckas kan du klistra in länken här.',
        taskId: args.taskId ?? null,
        attemptCount: resumeAttemptCount,
        attemptKey: args.taskId ? `${args.taskId}:1` : null,
        cancelEpoch: null,
        resumeAttemptCount,
        resumeAttemptKey: args.taskId ? `${args.taskId}:1` : null,
        applyUrl: null,
        filled: [],
        missing: [{ label: verificationLabel, reason: 'email_verification_needed_after_submit', required: true }],
      };

      const existing = await tx.waitpoint.findFirst({
        where: {
          job_key: args.jobKey,
          user_id: intent.user_id,
          kind: WaitpointKind.ANSWER_QUESTION,
          status: 'OPEN',
          reason_code: 'EMAIL_VERIFICATION_NEEDED',
        },
      });

      let waitpointId: string;
      if (existing) {
        waitpointId = existing.id;
        await tx.waitpoint.update({
          where: { id: existing.id },
          data: {
            prompt: prompt as Prisma.InputJsonValue,
            expires_at: new Date(Date.now() + 10 * 60 * 1000),
          },
        });
      } else {
        const wp = await tx.waitpoint.create({
          data: {
            job_key: args.jobKey,
            user_id: intent.user_id,
            kind: WaitpointKind.ANSWER_QUESTION,
            prompt: prompt as Prisma.InputJsonValue,
            status: 'OPEN',
            expires_at: new Date(Date.now() + 10 * 60 * 1000),
            reason_code: 'EMAIL_VERIFICATION_NEEDED',
            scope_type: 'JOB',
            scope_key: args.jobKey,
            resource_hash: '',
          },
        });
        waitpointId = wp.id;
      }

      await tx.jobEvent.create({
        data: {
          job_key: args.jobKey,
          type: JobEventType.WORKER_STEP,
          payload: {
            step: 'Pausad för e-postverifiering',
            reason: args.reason ?? 'email_verification_needed',
            externalRef: args.externalRef ?? null,
            waitpointId,
          },
          source: 'worker',
        },
      });

      return { ok: true, waitpointId, applyRunIds };
    }, { timeout: 20_000, maxWait: 10_000 });
  } catch (error) {
    if (error instanceof Error && error.message === 'no_intent') return { ok: false, reason: 'no_intent' };
    if (error instanceof Error) return { ok: false, reason: error.message };
    return { ok: false, reason: 'email_verification_mark_failed' };
  }
}
