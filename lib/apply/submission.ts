import type { SubmissionIntent } from '@prisma/client';
import { prisma } from '../db';
import { recordEvent, JobEventType } from '../events';
import { hasResolvedWaitpoint, WaitpointKind } from '../waitpoint';

/**
 * External side-effect boundary for submitting an application.
 *
 * Honest framing: we cannot guarantee *exactly-once* against the outside world
 * (an email provider or ATS may have accepted a request we never saw the ack
 * for). What we CAN guarantee is **at-most-once inside our system** plus a
 * **verify-on-resume** step that closes the "crashed after the external call,
 * before we recorded success" window.
 *
 * Two-phase marker:
 *   PREPARED ──(claim, BEFORE the external call)──▶ IN_FLIGHT ──(success)──▶ VERIFIED
 *
 * If a run crashes while IN_FLIGHT, the next attempt does NOT blind-retry: it
 * runs the caller's `verify()` to learn whether the application actually landed.
 * If it did → finalize. If it didn't → safe to perform once. If we can't verify
 * (no verifier) → we stop and ask a human rather than risk a double-submit.
 *
 * §A.2 (Execution Fidelity Layer): in BROWSER_ASSISTED mode the boundary refuses
 * to go IN_FLIGHT unless a CONFIRM_SUBMIT waitpoint has been resolved by a human.
 */

export type SubmissionMode = 'API_AUTO' | 'BROWSER_ASSISTED' | 'HUMAN_ONLY';

export type SubmitOutcome =
  | { status: 'VERIFIED'; intent: SubmissionIntent; externalRef?: string }
  | { status: 'ALREADY_VERIFIED'; intent: SubmissionIntent }
  | { status: 'BLOCKED_NO_COMMIT'; intent: SubmissionIntent } // browser mode, human hasn't confirmed
  | { status: 'NEEDS_VERIFICATION'; intent: SubmissionIntent }; // crashed IN_FLIGHT, can't auto-verify

export function submissionKey(jobKey: string): string {
  return `submit:${jobKey}`;
}

async function ensureIntent(jobKey: string, mode: SubmissionMode): Promise<SubmissionIntent> {
  const idempotency_key = submissionKey(jobKey);
  return prisma.submissionIntent.upsert({
    where: { idempotency_key },
    update: {},
    create: { job_key: jobKey, idempotency_key, mode, status: 'PREPARED' },
  });
}

async function finalizeVerified(intent: SubmissionIntent, externalRef?: string): Promise<SubmissionIntent> {
  const updated = await prisma.submissionIntent.update({
    where: { id: intent.id },
    data: { status: 'VERIFIED', verified_at: new Date(), external_ref: externalRef ?? intent.external_ref },
  });
  await recordEvent({
    jobKey: intent.job_key,
    type: JobEventType.SUBMITTED,
    payload: { intent_id: intent.id, mode: intent.mode, external_ref: updated.external_ref },
    source: 'system',
  });
  return updated;
}

/**
 * Run a submission through the two-phase boundary.
 *
 * @param perform the external side effect (send email / submit form). Called at
 *   most once per landed submission. Returns an optional provider reference.
 * @param verify  OPTIONAL idempotent check answering "did this already land?".
 *   Used only on the crash-resume path. Omit it for channels with no safe check
 *   (then a crashed IN_FLIGHT becomes NEEDS_VERIFICATION → human confirms).
 */
export async function submitWithBoundary(args: {
  jobKey: string;
  mode: SubmissionMode;
  perform: () => Promise<{ externalRef?: string }>;
  verify?: () => Promise<{ landed: boolean; externalRef?: string }>;
}): Promise<SubmitOutcome> {
  const intent = await ensureIntent(args.jobKey, args.mode);

  // Already done — exactly-once-in-system: never perform twice.
  if (intent.status === 'VERIFIED') {
    return { status: 'ALREADY_VERIFIED', intent };
  }

  // Crash-resume: a prior attempt went IN_FLIGHT and we never recorded success.
  // Verify instead of blind-retrying.
  if (intent.status === 'IN_FLIGHT') {
    if (!args.verify) {
      return { status: 'NEEDS_VERIFICATION', intent };
    }
    const check = await args.verify();
    if (check.landed) {
      const done = await finalizeVerified(intent, check.externalRef);
      return { status: 'VERIFIED', intent: done, externalRef: done.external_ref ?? undefined };
    }
    // Confirmed it didn't land → atomically claim recovery so two concurrent
    // recoveries can't both perform(). Exactly one wins IN_FLIGHT -> RECOVERING;
    // the loser (or a later arrival seeing RECOVERING) gets NEEDS_VERIFICATION.
    const reclaim = await prisma.submissionIntent.updateMany({
      where: { id: intent.id, status: 'IN_FLIGHT' },
      data: { status: 'RECOVERING' },
    });
    if (reclaim.count === 0) {
      const fresh = await prisma.submissionIntent.findUniqueOrThrow({ where: { id: intent.id } });
      if (fresh.status === 'VERIFIED') return { status: 'ALREADY_VERIFIED', intent: fresh };
      return { status: 'NEEDS_VERIFICATION', intent: fresh };
    }
    // We hold the recovery claim (status RECOVERING) — fall through to perform once.
  }

  // §A.2 hard boundary: browser submissions require an explicit human commit.
  if (args.mode === 'BROWSER_ASSISTED') {
    const committed = await hasResolvedWaitpoint(args.jobKey, WaitpointKind.CONFIRM_SUBMIT);
    if (!committed) {
      return { status: 'BLOCKED_NO_COMMIT', intent };
    }
  }

  // Claim atomically and write the IN_FLIGHT marker BEFORE the external call.
  // Only one caller can move PREPARED/FAILED -> IN_FLIGHT; concurrent callers lose.
  if (intent.status !== 'IN_FLIGHT') {
    const claim = await prisma.submissionIntent.updateMany({
      where: { id: intent.id, status: { in: ['PREPARED', 'FAILED'] } },
      data: { status: 'IN_FLIGHT', in_flight_at: new Date() },
    });
    if (claim.count === 0) {
      // Lost the race; re-read and report current state honestly.
      const fresh = await prisma.submissionIntent.findUniqueOrThrow({ where: { id: intent.id } });
      if (fresh.status === 'VERIFIED') return { status: 'ALREADY_VERIFIED', intent: fresh };
      return { status: 'NEEDS_VERIFICATION', intent: fresh };
    }
  }

  // The external side effect. From here, a crash leaves status IN_FLIGHT and the
  // next attempt will verify rather than re-send.
  try {
    const result = await args.perform();
    const done = await finalizeVerified(intent, result.externalRef);
    return { status: 'VERIFIED', intent: done, externalRef: done.external_ref ?? undefined };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await prisma.submissionIntent.update({
      where: { id: intent.id },
      data: { status: 'FAILED', last_error: message },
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

/**
 * Split two-phase boundary for the browser worker, where the external action
 * (clicking submit) happens in the worker, not here.
 *
 * `claimSubmit` writes the IN_FLIGHT marker BEFORE the worker clicks — and only
 * if the human has resolved the CONFIRM_SUBMIT waitpoint (§A.2). If a prior
 * attempt is already IN_FLIGHT (worker crashed mid-submit), it returns
 * `in_flight` so the worker verifies/asks rather than blind-clicking again.
 */
export type ClaimResult =
  | { ok: true; intent: SubmissionIntent }
  | { ok: false; reason: 'already_verified' | 'no_commit' | 'in_flight' };

export async function claimSubmit(jobKey: string, mode: SubmissionMode): Promise<ClaimResult> {
  const intent = await ensureIntent(jobKey, mode);
  if (intent.status === 'VERIFIED') return { ok: false, reason: 'already_verified' };

  if (mode === 'BROWSER_ASSISTED') {
    const committed = await hasResolvedWaitpoint(jobKey, WaitpointKind.CONFIRM_SUBMIT);
    if (!committed) return { ok: false, reason: 'no_commit' };
  }
  if (intent.status === 'IN_FLIGHT' || intent.status === 'RECOVERING') {
    return { ok: false, reason: 'in_flight' };
  }

  const claim = await prisma.submissionIntent.updateMany({
    where: { id: intent.id, status: { in: ['PREPARED', 'FAILED'] } },
    data: { status: 'IN_FLIGHT', in_flight_at: new Date() },
  });
  if (claim.count === 0) {
    const fresh = await prisma.submissionIntent.findUniqueOrThrow({ where: { id: intent.id } });
    return { ok: false, reason: fresh.status === 'VERIFIED' ? 'already_verified' : 'in_flight' };
  }
  const claimed = await prisma.submissionIntent.findUniqueOrThrow({ where: { id: intent.id } });
  return { ok: true, intent: claimed };
}

/** Finalize after the worker clicked submit: mark VERIFIED + record SUBMITTED. */
export async function confirmSubmitted(jobKey: string, externalRef?: string): Promise<SubmissionIntent> {
  const intent = await prisma.submissionIntent.findUnique({
    where: { idempotency_key: submissionKey(jobKey) },
  });
  if (!intent) throw new Error('No submission intent to confirm');
  if (intent.status === 'VERIFIED') return intent;
  return finalizeVerified(intent, externalRef);
}

/**
 * Verifiering som kommer efteråt från en extern sanningskälla, t.ex. Gmail-kvitto
 * från portal/arbetsgivare. Den får skapa intent om en äldre worker hann klicka
 * submit innan boundary-raden skrevs, men markerar fortfarande bara VERIFIED när
 * den externa bekräftelsen faktiskt finns.
 */
export async function confirmSubmittedFromExternal(
  jobKey: string,
  externalRef?: string,
  mode: SubmissionMode = 'BROWSER_ASSISTED',
): Promise<SubmissionIntent> {
  const intent = await ensureIntent(jobKey, mode);
  if (intent.status === 'VERIFIED') return intent;
  return finalizeVerified(intent, externalRef);
}
