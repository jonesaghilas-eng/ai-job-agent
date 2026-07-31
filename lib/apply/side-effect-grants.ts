import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { parsePreferences } from '../preferences';
import {
  AUTONOMY_POLICY_VERSION,
  canPerformRight,
  getAutonomyPolicy,
  policyHash as hashAutonomyPolicy,
  type AutonomyRight,
} from '../autonomy/policy';
import {
  jobSnapshotHash,
  NO_CV_DOCUMENT_HASH,
  verifiedCandidateSnapshotHash,
} from './snapshot-hashes';
import { submissionDocumentHash } from './document-snapshot';
import { resolveCurrentCvUpload } from './cv-artifact';

export const SIDE_EFFECT_GRANT_TTL_MS = 45_000;

export type GenericSideEffectKind =
  | 'CV_UPLOAD'
  | 'PORTAL_ACCOUNT_CREATE'
  | 'TERMS_ACCEPT'
  | 'EMAIL_SEND';

export type SideEffectTarget =
  | { kind: 'CV_UPLOAD' }
  | { kind: 'PORTAL_ACCOUNT_CREATE' }
  | { kind: 'TERMS_ACCEPT'; termsUrl: string; termsDocumentHash: string }
  | { kind: 'EMAIL_SEND'; recipient: string };

export type SideEffectBinding = {
  userId?: string;
  taskId: string;
  attempt: number;
  workerId: string;
  leaseToken: string;
  browserFence: string;
  browserLeaseGeneration: number;
  cancelEpoch: number;
  origin: string;
};

export type GenericSideEffectGrant = {
  token: string;
  kind: GenericSideEffectKind;
  grantId: string;
  intentId: '';
  userId: string;
  jobKey: string;
  taskId: string;
  attempt: number;
  workerId: string;
  leaseSnapshot: string;
  fenceSnapshot: string;
  fenceGeneration: number;
  cancelEpoch: number | null;
  policyHash: string;
  factHash: string;
  jobHash: string;
  documentHash: string;
  snapshotHash: string;
  effectKey: string;
  targetHash: string;
  consentVersion: string;
  quotaReservationId: '';
  dayKey: '';
  slot: 0;
  cap: 0;
  origin: string;
  ttlMs: number;
  issuedAt: string;
  expiresAt: string;
};

type GrantSnapshot = {
  userId: string;
  jobKey: string;
  taskId: string;
  attempt: number;
  workerId: string;
  leaseSnapshot: string;
  fenceSnapshot: string;
  fenceGeneration: number;
  cancelEpoch: number | null;
  policyHash: string;
  factHash: string;
  jobHash: string;
  documentHash: string;
  origin: string;
  effect: {
    kind: GenericSideEffectKind;
    effectKey: string;
    targetHash: string;
    consentVersion: string;
  };
};

type BuiltGrant = {
  snapshot: GrantSnapshot;
  targetRef: string;
};

type GenericGrantRow = {
  id: string;
  user_id: string;
  token_hash: string;
  kind: GenericSideEffectKind;
  status: string;
  issued_at: Date | string;
  expires_at: Date | string;
  snapshot_hash: string;
};

const KIND_RIGHT: Record<GenericSideEffectKind, AutonomyRight> = {
  CV_UPLOAD: 'cv_upload',
  PORTAL_ACCOUNT_CREATE: 'portal_account_create',
  TERMS_ACCEPT: 'terms_accept',
  EMAIL_SEND: 'email_send',
};

const KNOWN_ATS_SUFFIXES = [
  'greenhouse.io',
  'lever.co',
  'teamtailor.com',
  'myworkdayjobs.com',
  'workday.com',
  'smartrecruiters.com',
  'successfactors.com',
  'oraclecloud.com',
  'jobylon.com',
  'varbi.com',
  'reachmee.com',
  'talentech.io',
];

const PUBLIC_MAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'yahoo.com',
  'proton.me',
  'protonmail.com',
]);

class GrantError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonical(nested)]),
    );
  }
  return value;
}

export function sideEffectHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const LOCAL_MODE = process.env.NEXUS_LOCAL_MODE === 'true';

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost'
    || hostname === '127.0.0.1'
    || hostname === '[::1]'
    || hostname.endsWith('.localhost');
}

function normalizeOrigin(raw: string | null | undefined): string | null {
  try {
    const url = new URL(raw ?? '');
    if (url.username || url.password) return null;
    if (url.protocol !== 'https:' && !(LOCAL_MODE && url.protocol === 'http:' && isLoopback(url.hostname))) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function hostnameMatches(left: string, right: string): boolean {
  return left === right || left.endsWith(`.${right}`) || right.endsWith(`.${left}`);
}

function isKnownAts(hostname: string): boolean {
  return KNOWN_ATS_SUFFIXES.some((suffix) => hostnameMatches(hostname, suffix));
}

function emailAddress(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(value)
    ? value
    : null;
}

function emailFromTarget(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    if (/^mailto:/i.test(raw)) {
      return emailAddress(decodeURIComponent(raw.slice('mailto:'.length).split('?')[0] ?? ''));
    }
  } catch {
    return null;
  }
  return emailAddress(raw);
}

export function verifyEmailRecipient(args: {
  recipient: string;
  applyMethod: string | null;
  applyTarget: string | null;
  jobUrl: string;
}): 'STRUCTURED_TARGET' | 'VERIFIED_JOB_DOMAIN' | null {
  const recipient = emailAddress(args.recipient);
  if (!recipient) return null;
  const structured = emailFromTarget(args.applyTarget);
  if (args.applyMethod === 'EMAIL' && structured === recipient) return 'STRUCTURED_TARGET';

  const recipientDomain = recipient.split('@')[1]!;
  if (PUBLIC_MAIL_DOMAINS.has(recipientDomain) || isKnownAts(recipientDomain)) return null;
  const jobHostname = (() => {
    try {
      const parsed = new URL(args.jobUrl);
      return parsed.protocol === 'https:' ? parsed.hostname.toLowerCase() : '';
    } catch {
      return '';
    }
  })();
  return jobHostname && !isKnownAts(jobHostname) && hostnameMatches(recipientDomain, jobHostname)
    ? 'VERIFIED_JOB_DOMAIN'
    : null;
}

function allowedCurrentOrigin(origin: string, jobUrl: string, applyTarget: string | null): boolean {
  const current = normalizeOrigin(origin);
  if (!current) return false;
  const currentHost = new URL(current).hostname.toLowerCase();
  const candidates = [jobUrl, applyTarget]
    .map((raw) => normalizeOrigin(raw))
    .filter((value): value is string => Boolean(value))
    .map((value) => new URL(value).hostname.toLowerCase());
  return candidates.some((host) => {
    // ATS tenants are separate security principals. Sharing teamtailor.com (or
    // another provider suffix) is never enough to authorize a side effect.
    if (isKnownAts(currentHost) || isKnownAts(host)) return currentHost === host;
    return hostnameMatches(currentHost, host);
  });
}

function encodeLeaseSnapshot(token: string, generation: number): string {
  return `v1:${generation}:${sha256(token)}`;
}

function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

async function buildGrant(
  tx: Prisma.TransactionClient,
  jobKey: string,
  binding: SideEffectBinding,
  target: SideEffectTarget,
): Promise<BuiltGrant> {
  const job = await tx.job.findUnique({
    where: { id: jobKey },
    select: {
      id: true,
      user_id: true,
      title: true,
      company: true,
      description: true,
      url: true,
      apply_method: true,
      apply_target: true,
      content_hash: true,
    },
  });
  if (!job || (binding.userId && binding.userId !== job.user_id)) throw new GrantError('STALE_SNAPSHOT');
  if (target.kind === 'EMAIL_SEND' && binding.taskId === '') throw new GrantError('TASK_REQUIRED');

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
  if (!user) throw new GrantError('STALE_SNAPSHOT');

  const task = await tx.applyTask.findFirst({
    where: {
      id: binding.taskId,
      job_id: jobKey,
      status: 'BROWSER_RUNNING',
      worker_id: binding.workerId,
    },
    select: {
      id: true,
      attempt_count: true,
      worker_id: true,
      lease_until: true,
      cancel_epoch: true,
    },
  });
  if (!task
    || task.attempt_count !== binding.attempt
    || !task.lease_until
    || task.lease_until.getTime() <= Date.now()
    || task.cancel_epoch !== binding.cancelEpoch) {
    throw new GrantError('STALE_SNAPSHOT');
  }

  const browserLease = await tx.browserLease.findFirst({
    where: {
      id: binding.browserFence,
      user_id: job.user_id,
      owner_task_id: task.id,
      status: 'ACTIVE',
      fence_token: binding.leaseToken,
      generation: binding.browserLeaseGeneration,
    },
    select: { id: true, fence_token: true, generation: true, lease_until: true },
  });
  if (!browserLease || browserLease.lease_until.getTime() <= Date.now()) throw new GrantError('STALE_SNAPSHOT');

  const origin = normalizeOrigin(binding.origin);
  if (!origin || !allowedCurrentOrigin(origin, job.url, job.apply_target)) throw new GrantError('INVALID_ORIGIN');

  const prefs = parsePreferences(user.preferences_json);
  const policy = getAutonomyPolicy(prefs);
  if (!canPerformRight(policy, KIND_RIGHT[target.kind])) throw new GrantError('CONSENT_REQUIRED');

  const policyHash = hashAutonomyPolicy(policy);
  const factHash = await verifiedCandidateSnapshotHash(tx, job.user_id);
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
  const applicationDocument = target.kind === 'EMAIL_SEND'
    ? await tx.application.findFirst({
        where: { user_id: job.user_id, job_id: jobKey },
        orderBy: { timestamp: 'desc' },
        select: { cover_letter: true, critique_json: true },
      })
    : null;
  // CV_UPLOAD must bind to the exact bytes/text the host attaches. EMAIL_SEND
  // binds to the full outgoing document bundle so editing either the CV,
  // grounded letter or its audit invalidates an outstanding grant.
  const documentHash = target.kind === 'EMAIL_SEND'
    ? submissionDocumentHash({
        cvFile: user.cv_file,
        cvText: user.cv_text,
        cvUploadDocumentHash: currentCv?.documentHash,
        coverLetter: applicationDocument?.cover_letter,
        coverLetterAuditJson: applicationDocument?.critique_json,
      })
    : currentCv?.documentHash ?? NO_CV_DOCUMENT_HASH;

  let targetRef: string;
  let targetHash: string;
  if (target.kind === 'CV_UPLOAD') {
    if (!currentCv) throw new GrantError('CV_MISSING');
    targetRef = documentHash;
    targetHash = documentHash;
  } else if (target.kind === 'PORTAL_ACCOUNT_CREATE') {
    const hostname = new URL(origin).hostname.toLowerCase();
    if (!isKnownAts(hostname)) throw new GrantError('UNVERIFIED_PORTAL_DOMAIN');
    targetRef = hostname;
    targetHash = sideEffectHash({ portal: hostname });
  } else if (target.kind === 'TERMS_ACCEPT') {
    const termsOrigin = normalizeOrigin(target.termsUrl);
    if (!termsOrigin || termsOrigin !== origin || !/^[a-f0-9]{64}$/.test(target.termsDocumentHash)) {
      throw new GrantError('UNVERIFIED_TERMS_DOCUMENT');
    }
    const termsUrl = target.termsUrl.slice(0, 1900);
    targetRef = `${termsUrl}#nexus-document-sha256=${target.termsDocumentHash}`;
    targetHash = sideEffectHash({ url: termsUrl, documentHash: target.termsDocumentHash });
  } else {
    const recipient = emailAddress(target.recipient);
    const recipientSource = recipient
      ? verifyEmailRecipient({
          recipient,
          applyMethod: job.apply_method,
          applyTarget: job.apply_target,
          jobUrl: job.url,
        })
      : null;
    if (!recipient || !recipientSource) throw new GrantError('UNVERIFIED_EMAIL_RECIPIENT');
    targetRef = `${recipientSource}:${recipient}`;
    targetHash = sideEffectHash({ recipient, source: recipientSource });
  }

  const cancelEpoch = task.cancel_epoch;
  const effectKey = sideEffectHash({
    kind: target.kind,
    userId: job.user_id,
    jobKey,
    taskId: task.id,
    attempt: task.attempt_count,
    cancelEpoch,
    origin,
    targetHash,
  });
  const snapshot: GrantSnapshot = {
    userId: job.user_id,
    jobKey,
    taskId: task.id,
    attempt: task.attempt_count,
    workerId: task.worker_id!,
    leaseSnapshot: encodeLeaseSnapshot(browserLease.fence_token, browserLease.generation),
    fenceSnapshot: browserLease.id,
    fenceGeneration: browserLease.generation,
    cancelEpoch,
    policyHash,
    factHash,
    jobHash,
    documentHash,
    origin,
    effect: {
      kind: target.kind,
      effectKey,
      targetHash,
      consentVersion: AUTONOMY_POLICY_VERSION,
    },
  };
  return { snapshot, targetRef };
}

function wireGrant(
  token: string,
  grantId: string,
  issuedAt: Date,
  expiresAt: Date,
  snapshot: GrantSnapshot,
): GenericSideEffectGrant {
  return {
    token,
    kind: snapshot.effect.kind,
    grantId,
    intentId: '',
    userId: snapshot.userId,
    jobKey: snapshot.jobKey,
    taskId: snapshot.taskId,
    attempt: snapshot.attempt,
    workerId: snapshot.workerId,
    leaseSnapshot: snapshot.leaseSnapshot,
    fenceSnapshot: snapshot.fenceSnapshot,
    fenceGeneration: snapshot.fenceGeneration,
    cancelEpoch: snapshot.cancelEpoch,
    policyHash: snapshot.policyHash,
    factHash: snapshot.factHash,
    jobHash: snapshot.jobHash,
    documentHash: snapshot.documentHash,
    snapshotHash: sideEffectHash(snapshot),
    effectKey: snapshot.effect.effectKey,
    targetHash: snapshot.effect.targetHash,
    consentVersion: snapshot.effect.consentVersion,
    quotaReservationId: '',
    dayKey: '',
    slot: 0,
    cap: 0,
    origin: snapshot.origin,
    ttlMs: SIDE_EFFECT_GRANT_TTL_MS,
    issuedAt: issuedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
}

export async function issueSideEffectGrant(
  jobKey: string,
  binding: SideEffectBinding,
  target: SideEffectTarget,
): Promise<
  | { ok: true; grant: GenericSideEffectGrant }
  | { ok: false; reason: string }
> {
  try {
    return await prisma.$transaction(async (tx) => {
      const now = new Date();
      const { snapshot, targetRef } = await buildGrant(tx, jobKey, binding, target);
      const grantId = randomUUID();
      const token = randomBytes(32).toString('base64url');
      const issuedAt = new Date();
      const expiresAt = new Date(issuedAt.getTime() + SIDE_EFFECT_GRANT_TTL_MS);
      const snapshotHash = sideEffectHash(snapshot);
      try {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO "SideEffectGrant" (
            "id", "user_id", "intent_id", "quota_reservation_id", "effect_key",
            "target_ref", "target_hash", "consent_version", "token_hash", "kind",
            "status", "job_key", "task_id", "attempt", "worker_id",
            "lease_snapshot", "fence_snapshot", "cancel_epoch", "policy_hash",
            "fact_hash", "job_hash", "document_hash", "origin", "snapshot_hash", "ttl_ms",
            "issued_at", "expires_at", "consumed_at", "completed_at"
          ) VALUES (
            ${grantId}, ${snapshot.userId}, NULL, NULL, ${snapshot.effect.effectKey},
            ${targetRef}, ${snapshot.effect.targetHash}, ${snapshot.effect.consentVersion},
            ${sha256(token)}, ${snapshot.effect.kind}, 'ISSUED', ${snapshot.jobKey},
            ${snapshot.taskId}, ${snapshot.attempt}, ${snapshot.workerId},
            ${snapshot.leaseSnapshot}, ${snapshot.fenceSnapshot}, ${snapshot.cancelEpoch},
            ${snapshot.policyHash}, ${snapshot.factHash}, ${snapshot.jobHash}, ${snapshot.documentHash},
            ${snapshot.origin}, ${snapshotHash}, ${SIDE_EFFECT_GRANT_TTL_MS},
            ${issuedAt}, ${expiresAt}, NULL, NULL
          )
        `);
      } catch (error) {
        if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
          // Try to reissue an existing non-consumed grant so in-progress jobs can
          // recover from earlier failed/timed-out side effects (e.g. CV upload).
          const existing = await tx.$queryRaw<GenericGrantRow[]>(Prisma.sql`
            SELECT "id", "status", "issued_at", "expires_at"
            FROM "SideEffectGrant"
            WHERE "effect_key" = ${snapshot.effect.effectKey}
              AND "kind" = ${snapshot.effect.kind}
              AND "job_key" = ${snapshot.jobKey}
            LIMIT 1
          `);
          const row = existing[0];
          if (!row || asDate(row.expires_at).getTime() <= now.getTime()) {
            return { ok: false, reason: 'GRANT_ALREADY_EXPIRED' } as const;
          }
          if (row.status === 'CONSUMED') {
            return { ok: false, reason: 'GRANT_ALREADY_CONSUMED' } as const;
          }
          const reusedId = row.id;
          const newToken = randomBytes(32).toString('base64url');
          await tx.$executeRaw(Prisma.sql`
            UPDATE "SideEffectGrant"
            SET
              "token_hash" = ${sha256(newToken)},
              "status" = 'ISSUED',
              "target_ref" = ${targetRef},
              "target_hash" = ${snapshot.effect.targetHash},
              "consent_version" = ${snapshot.effect.consentVersion},
              "snapshot_hash" = ${snapshotHash},
              "origin" = ${snapshot.origin},
              "ttl_ms" = ${SIDE_EFFECT_GRANT_TTL_MS},
              "issued_at" = ${issuedAt},
              "expires_at" = ${expiresAt},
              "consumed_at" = NULL,
              "completed_at" = NULL
            WHERE "id" = ${reusedId}
              AND "status" != 'CONSUMED'
          `);
          return { ok: true, grant: wireGrant(newToken, reusedId, issuedAt, expiresAt, snapshot) } as const;
        }
        throw error;
      }
      return { ok: true, grant: wireGrant(token, grantId, issuedAt, expiresAt, snapshot) } as const;
    }, { timeout: 20_000, maxWait: 10_000 });
  } catch (error) {
    if (error instanceof GrantError) return { ok: false, reason: error.code };
    throw error;
  }
}

export async function consumeSideEffectGrant(args: {
  jobKey: string;
  grantId: string;
  token: string;
  binding: SideEffectBinding;
  target: SideEffectTarget;
}): Promise<
  | { ok: true; grant: GenericSideEffectGrant }
  | { ok: false; reason: string }
> {
  try {
    return await prisma.$transaction(async (tx) => {
      const { snapshot } = await buildGrant(tx, args.jobKey, args.binding, args.target);
      const rows = await tx.$queryRaw<GenericGrantRow[]>(Prisma.sql`
        SELECT "id", "user_id", "token_hash", "kind", "status",
               "issued_at", "expires_at", "snapshot_hash"
        FROM "SideEffectGrant"
        WHERE "id" = ${args.grantId}
          AND "user_id" = ${snapshot.userId}
          AND "job_key" = ${args.jobKey}
          AND "kind" = ${snapshot.effect.kind}
        LIMIT 1
      `);
      const row = rows[0];
      const now = new Date();
      if (!row) return { ok: false, reason: 'GRANT_MISSING' } as const;
      if (row.status !== 'ISSUED') return { ok: false, reason: 'GRANT_ALREADY_CONSUMED' } as const;
      if (asDate(row.expires_at).getTime() <= now.getTime()) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE "SideEffectGrant"
          SET "status" = 'REVOKED', "consumed_at" = ${now}, "completed_at" = ${now}
          WHERE "id" = ${row.id} AND "status" = 'ISSUED'
        `);
        return { ok: false, reason: 'GRANT_EXPIRED' } as const;
      }
      if (row.token_hash !== sha256(args.token) || row.snapshot_hash !== sideEffectHash(snapshot)) {
        return { ok: false, reason: 'GRANT_SNAPSHOT_MISMATCH' } as const;
      }
      const changed = await tx.$executeRaw(Prisma.sql`
        UPDATE "SideEffectGrant"
        SET "status" = 'CONSUMED', "consumed_at" = ${now}
        WHERE "id" = ${row.id}
          AND "status" = 'ISSUED'
          AND "expires_at" > ${now}
      `);
      if (Number(changed) !== 1) return { ok: false, reason: 'GRANT_ALREADY_CONSUMED' } as const;
      return {
        ok: true,
        grant: wireGrant(args.token, row.id, asDate(row.issued_at), asDate(row.expires_at), snapshot),
      } as const;
    }, { timeout: 20_000, maxWait: 10_000 });
  } catch (error) {
    if (error instanceof GrantError) return { ok: false, reason: error.code };
    throw error;
  }
}

export async function completeSideEffectGrant(args: {
  userId: string;
  grantId: string;
  token: string;
  succeeded: boolean;
}): Promise<boolean> {
  const now = new Date();
  const changed = await prisma.$executeRaw(Prisma.sql`
    UPDATE "SideEffectGrant"
    SET "status" = ${args.succeeded ? 'COMPLETED' : 'REVOKED'}, "completed_at" = ${now}
    WHERE "id" = ${args.grantId}
      AND "user_id" = ${args.userId}
      AND "token_hash" = ${sha256(args.token)}
      AND "status" = 'CONSUMED'
  `);
  return Number(changed) === 1;
}

export async function markSideEffectGrantPossiblyCommitted(args: {
  userId: string;
  grantId: string;
  token: string;
}): Promise<boolean> {
  const now = new Date();
  const changed = await prisma.$executeRaw(Prisma.sql`
    UPDATE "SideEffectGrant"
    SET "status" = 'POSSIBLY_COMMITTED', "completed_at" = ${now}
    WHERE "id" = ${args.grantId}
      AND "user_id" = ${args.userId}
      AND "token_hash" = ${sha256(args.token)}
      AND "status" = 'CONSUMED'
  `);
  return Number(changed) === 1;
}

export const sideEffectGrantInternals = {
  allowedCurrentOrigin,
  emailAddress,
  normalizeOrigin,
};
