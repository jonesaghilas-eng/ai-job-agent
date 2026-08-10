import type { Page } from 'playwright';
import type { QueueItem, StageReport } from './types.js';
import { BrowserActionBroker, type LocalSideEffectGrant } from './browser-action-broker.js';
import { api } from './api-client.js';
import { clickSubmit } from './submit-auth.js';
import { canSubmit } from './autonomy-policy.js';
import { report, reportTask, answerSnapshots, deadLetter, capture } from './reporter.js';
import { bodyText } from './form-filler.js';
import {
  collectHostSubmissionEvidence,
  hasQualifiedSubmissionEvidence,
  isEmailVerificationNeededPage,
  observeSubmissionNetworkEvidence,
  snapshotFormAnswers,
  verifyViaApplicationsListEvidence,
  visibleValidationErrors,
  type HostSubmissionEvidence,
} from './verification.js';
import { runtimeGate } from './runtime-gate.js';

type ClaimResponse = {
  ok: boolean;
  reason?: string;
  intentId?: string;
  grant?: {
    token?: string;
    kind?: string;
    grantId?: string;
    intentId?: string;
    userId?: string;
    jobKey?: string;
    taskId?: string;
    attempt?: number;
    workerId?: string | null;
    leaseSnapshot?: string | null;
    fenceSnapshot?: string | null;
    fenceGeneration?: number | null;
    cancelEpoch?: number | null;
    policyHash?: string;
    factHash?: string | null;
    jobHash?: string;
    documentHash?: string | null;
    snapshotHash?: string;
    quotaReservationId?: string;
    dayKey?: string;
    slot?: number;
    cap?: number;
    origin?: string;
    ttlMs?: number;
    issuedAt?: string | number;
    expiresAt?: string | number;
  };
};

export type SubmitExecutorResult =
  | { status: 'VERIFIED'; evidence: HostSubmissionEvidence[] }
  | { status: 'POSSIBLY_COMMITTED'; evidence: HostSubmissionEvidence[]; reason: string }
  | { status: 'NEEDS_INBOX_VERIFICATION'; evidence: HostSubmissionEvidence[]; intentId: string; grantToken: string; externalRef: string }
  | { status: 'DENIED'; reason: string };

function parseGrant(claim: ClaimResponse, item: QueueItem, workerId: string): LocalSideEffectGrant | null {
  const raw = claim.grant;
  if (!raw?.token
    || raw.kind !== 'FINAL_SUBMIT'
    || !raw.grantId
    || !raw.intentId
    || raw.intentId !== claim.intentId
    || !raw.userId
    || raw.userId !== item.userId
    || raw.jobKey !== item.jobKey
    || !raw.quotaReservationId
    || !raw.dayKey
    || !raw.origin
    || !raw.policyHash
    || !raw.jobHash
    || !raw.snapshotHash) return null;
  if (raw.workerId !== workerId) return null;
  if (raw.fenceGeneration !== item.browserLeaseGeneration
    || raw.fenceSnapshot !== item.browserLeaseId
    || !raw.leaseSnapshot?.startsWith(`v1:${item.browserLeaseGeneration}:`)) return null;
  const issuedAt = typeof raw.issuedAt === 'number' ? raw.issuedAt : Date.parse(String(raw.issuedAt ?? ''));
  const expiresAt = typeof raw.expiresAt === 'number' ? raw.expiresAt : Date.parse(String(raw.expiresAt ?? ''));
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt)) return null;
  if (!Number.isSafeInteger(raw.ttlMs)
    || !Number.isSafeInteger(raw.slot)
    || !Number.isSafeInteger(raw.cap)
    || (raw.cancelEpoch !== null && raw.cancelEpoch !== undefined && !Number.isSafeInteger(raw.cancelEpoch))) return null;
  return {
    token: raw.token,
    kind: 'FINAL_SUBMIT',
    grantId: raw.grantId,
    intentId: raw.intentId,
    userId: raw.userId,
    jobKey: raw.jobKey,
    taskId: raw.taskId,
    attempt: raw.attempt,
    workerId: raw.workerId ?? null,
    leaseSnapshot: raw.leaseSnapshot ?? null,
    fenceSnapshot: raw.fenceSnapshot ?? null,
    fenceGeneration: raw.fenceGeneration ?? null,
    cancelEpoch: raw.cancelEpoch ?? null,
    policyHash: raw.policyHash,
    factHash: raw.factHash ?? null,
    jobHash: raw.jobHash,
    documentHash: raw.documentHash ?? null,
    snapshotHash: raw.snapshotHash,
    quotaReservationId: raw.quotaReservationId,
    dayKey: raw.dayKey,
    slot: raw.slot!,
    cap: raw.cap!,
    origin: raw.origin,
    ttlMs: raw.ttlMs!,
    issuedAt,
    expiresAt,
  };
}

async function markPossiblyCommitted(args: {
  item: QueueItem;
  page: Page;
  provider: string;
  stageReport: StageReport[];
  reason: string;
  intentId?: string;
  grantToken?: string;
  evidence: HostSubmissionEvidence[];
}): Promise<SubmitExecutorResult> {
  await api('/api/worker/unverified-submission', {
    method: 'POST',
    body: JSON.stringify({
      jobKey: args.item.jobKey,
      intentId: args.intentId,
      grantToken: args.grantToken,
      externalRef: args.page.url(),
      reason: args.reason,
      evidence: args.evidence,
    }),
  }).catch(() => {});
  // The server transition above clears the worker lease atomically with the
  // uncertain state. Do not issue a second fenced task update here: it would
  // necessarily be stale and could mask the durable safety state.
  await deadLetter(args.item.jobKey, 'possibly_committed', args.reason, await capture(args.page, {
    applyUrl: args.item.applyUrl,
    provider: args.provider,
    evidence: args.evidence,
  }));
  await report(args.item.jobKey, 'Submitutfallet är osäkert', 'Jobbet har parkerats permanent för automatisk retry för att förhindra dubbelansökan.');
  return { status: 'POSSIBLY_COMMITTED', evidence: args.evidence, reason: args.reason };
}

/**
 * The only worker component allowed to dispatch the final submit action.
 * It consumes one server-issued grant locally, clicks exactly once, and trusts
 * only host-collected evidence. Generative engines never call this executor.
 */
export async function executeSubmissionCommit(args: {
  broker: BrowserActionBroker;
  item: QueueItem;
  page: Page;
  provider: string;
  stageReport: StageReport[];
  workerId: string;
  assertAuthority?: () => void | Promise<void>;
}): Promise<SubmitExecutorResult> {
  if (args.item.prepareOnly) {
    await report(args.item.jobKey, 'Submit stoppades: prepare-only', 'prepare_only');
    return { status: 'DENIED', reason: 'prepare_only' };
  }
  const leaseExpiresAt = Date.parse(String(args.item.browserLeaseUntil ?? ''));
  if (
    !args.item.browserLeaseId
    || !args.item.browserFenceToken
    || !Number.isSafeInteger(args.item.browserLeaseGeneration)
    || Number(args.item.browserLeaseGeneration) < 1
    || !Number.isFinite(leaseExpiresAt)
    || leaseExpiresAt <= Date.now()
  ) {
    const reason = 'missing_or_expired_browser_lease_fence';
    await report(args.item.jobKey, 'Submit stoppades: browser-lease saknas', reason);
    return { status: 'DENIED', reason };
  }
  let origin: string;
  try {
    origin = new URL(args.page.url()).origin;
  } catch {
    return { status: 'DENIED', reason: 'invalid_current_origin' };
  }
  const auto = canSubmit(args.item.autonomyPolicy, args.item.autoSubmit ?? false);
  const claim = await api<ClaimResponse>('/api/worker/claim-submit', {
    method: 'POST',
    body: JSON.stringify({
      jobKey: args.item.jobKey,
      taskId: args.item.applyTaskId,
      attempt: args.item.attemptCount ?? 0,
      workerId: args.workerId,
      // Transport the active lease identity and rotating secret to the central
      // grant issuer. Generation is included as an explicit audit snapshot.
      leaseToken: args.item.browserFenceToken,
      browserFence: args.item.browserLeaseId,
      browserLeaseGeneration: args.item.browserLeaseGeneration,
      cancelEpoch: args.item.cancelEpoch,
      policyHash: args.item.policyHash,
      factHash: args.item.factHash,
      documentHash: args.item.documentHash ?? undefined,
      origin,
      auto,
    }),
  });
  if (!claim.ok) {
    const reason = claim.reason ?? 'submit_claim_denied';
    await report(args.item.jobKey, 'Submit nekades av säkerhetskärnan', reason);
    return { status: 'DENIED', reason };
  }
  const grant = parseGrant(claim, args.item, args.workerId);
  if (!claim.intentId || !grant) {
    const reason = 'claim_response_missing_bound_intent_or_grant';
    await report(args.item.jobKey, 'Submit stoppades: ogiltigt grant', reason);
    return { status: 'DENIED', reason };
  }
  try {
    args.broker.registerGrant(grant);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'invalid_local_grant';
    await report(args.item.jobKey, 'Submit stoppades: grant-bindning matchar inte', reason);
    return { status: 'DENIED', reason };
  }
  const answers = await snapshotFormAnswers(args.page);
  if (answers.length) answerSnapshots.set(args.item.jobKey, answers);
  const beforeUrl = args.page.url();
  const network = observeSubmissionNetworkEvidence(args.page, args.item.jobKey);

  await report(args.item.jobKey, auto ? 'Skickar ansökan (autopilot)' : 'Skickar ansökan');
  const submit = await clickSubmit(args.page, async () => {
    const gateBefore = runtimeGate();
    if (gateBefore.blocked || Date.now() >= grant.expiresAt) return false;
    await args.assertAuthority?.();
    const gateAfter = runtimeGate();
    if (gateAfter.blocked || Date.now() >= grant.expiresAt) return false;
    return await args.broker.authorize({
      kind: 'FINAL_SUBMIT',
      currentUrl: args.page.url(),
      grantToken: grant.token,
    }) === 'ALLOW';
  });
  if (!submit.clicked) {
    const networkEvidence = await network.stop();
    return markPossiblyCommitted({
      ...args,
      reason: 'final_submit_dispatch_not_confirmed',
      intentId: claim.intentId,
      grantToken: grant.token,
      evidence: networkEvidence,
    });
  }
  await report(args.item.jobKey, 'Exakt ett slutklick utfört', submit.strategy);
  await args.page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
  await args.page.waitForTimeout(800);
  const postSubmitUrl = args.page.url();
  const postSubmitText = await bodyText(args.page);
  if (isEmailVerificationNeededPage(postSubmitUrl, postSubmitText)) {
    const networkEvidence = await network.stop();
    await report(args.item.jobKey, 'Submit landade på e-postverifieringssida', postSubmitUrl);
    return {
      status: 'NEEDS_INBOX_VERIFICATION',
      evidence: networkEvidence,
      intentId: claim.intentId,
      grantToken: grant.token,
      externalRef: postSubmitUrl,
    };
  }
  await args.page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
  const [networkEvidence, domEvidence] = await Promise.all([
    network.stop(),
    collectHostSubmissionEvidence(args.page, beforeUrl, args.item.title, args.item.jobKey, args.item.company),
  ]);
  const evidence = [...networkEvidence, ...domEvidence];
  if (!hasQualifiedSubmissionEvidence(evidence) && (await visibleValidationErrors(args.page)).length === 0) {
    const portal = await verifyViaApplicationsListEvidence(args.page, args.item.title, args.item.company, args.item.jobKey);
    if (portal) evidence.push(portal);
  }
  if (!hasQualifiedSubmissionEvidence(evidence)) {
    const validationErrors = await visibleValidationErrors(args.page);
    const reason = validationErrors.length > 0
      ? `submit_dispatched_validation_visible:${validationErrors.length}`
      : 'submit_dispatched_without_qualified_host_evidence';
    return markPossiblyCommitted({
      ...args,
      reason,
      intentId: claim.intentId,
      grantToken: grant.token,
      evidence,
    });
  }

  try {
    await api('/api/worker/submitted', {
      method: 'POST',
      body: JSON.stringify({
        jobKey: args.item.jobKey,
        intentId: claim.intentId,
        grantToken: grant.token,
        externalRef: args.page.url(),
        evidence,
      }),
    });
  } catch {
    // The callback may have committed even when its response was lost. Preserve
    // the qualified evidence through the unverified path and never retry-click.
    return markPossiblyCommitted({
      ...args,
      reason: 'qualified_evidence_persist_callback_uncertain',
      intentId: claim.intentId,
      grantToken: grant.token,
      evidence,
    });
  }
  await reportTask(args.item, 'SUBMITTED_VERIFIED', 'SUBMITTED_VERIFIED_HOST_EVIDENCE', {
    provider: args.provider,
    stageReport: args.stageReport,
  });
  await report(args.item.jobKey, 'Ansökan verifierad med kvalificerad hostevidens', `${evidence.length} evidenssignal(er)`);
  return { status: 'VERIFIED', evidence };
}
