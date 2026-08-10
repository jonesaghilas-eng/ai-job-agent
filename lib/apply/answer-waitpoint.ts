import { prisma } from '../db';
import { parsePreferences, sanitizePreferences } from '../preferences';
import { ApplyTaskStatus, REQUEUE_AFTER_INPUT_STATUSES, refreshApplyRunCounts, resumeParentAutopilotRuns } from './run';
import { recordEvent, JobEventType } from '../events';
import { sealTransientAnswer } from './transient-answer';
import { upsertCandidateAnswer } from '../profile-memory';
import { DATA_LIMITS } from '../data-limits';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9åäö]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
const TRANSIENT_ANSWER = /verifieringskod|bekräftelsekod|engångskod|e-?postkod|sms[-\s]?kod|2fa|mfa|magic link|\bkod\b|\bcode\b|bankid/i;

export type WaitpointAnswer = { label: string; value: string; transient?: boolean };

class StaleWaitpointBindingError extends Error {
  constructor() {
    super('waitpoint task/attempt is stale or no longer parked');
    this.name = 'StaleWaitpointBindingError';
  }
}

/**
 * Answer a blocked question with real info, resolve the waitpoint, and requeue the
 * job so the worker retries with the new facts. Shared by the in-app inline form
 * AND the Telegram reply handler, so the user can answer from either place.
 * Reusable answers persist to the profile; verification codes stay transient.
 */
export async function answerWaitpoint(userId: string, waitpointId: string, rawAnswers: WaitpointAnswer[]): Promise<{ ok: boolean; saved: number; requeued: number; jobKey?: string; error?: string }> {
  if (rawAnswers.length > DATA_LIMITS.waitpointAnswers) {
    return { ok: false, saved: 0, requeued: 0, error: 'too many answers' };
  }
  const answers = rawAnswers
    .map((a) => ({
      label: (a.label ?? '').trim().slice(0, DATA_LIMITS.waitpointLabelChars),
      value: (a.value ?? '').trim().slice(0, DATA_LIMITS.waitpointAnswerChars),
      transient: a.transient === true || TRANSIENT_ANSWER.test(a.label ?? ''),
    }))
    .filter((a) => a.label && a.value)
    .slice(0, DATA_LIMITS.waitpointAnswers);
  if (answers.length === 0) return { ok: false, saved: 0, requeued: 0, error: 'no answers' };

  const wp = await prisma.waitpoint.findFirst({
    where: { id: waitpointId, user_id: userId },
    select: {
      id: true,
      job_key: true,
      status: true,
      kind: true,
      expires_at: true,
      prompt: true,
    },
  });
  if (!wp) return { ok: false, saved: 0, requeued: 0, error: 'waitpoint not found' };
  if (
    wp.kind !== 'ANSWER_QUESTION' ||
    wp.status !== 'OPEN' ||
    (wp.expires_at && wp.expires_at.getTime() <= Date.now())
  ) {
    return {
      ok: false,
      saved: 0,
      requeued: 0,
      error: 'waitpoint is not an active answer request',
    };
  }
  const prompt = wp.prompt && typeof wp.prompt === 'object' && !Array.isArray(wp.prompt)
    ? wp.prompt as Record<string, unknown>
    : {};
  const boundTaskId = typeof prompt.taskId === 'string' ? prompt.taskId : '';
  const boundAttempt = Number(prompt.attemptCount);
  const boundCancelEpoch = Number(prompt.cancelEpoch);
  if (
    !boundTaskId ||
    !Number.isSafeInteger(boundAttempt) ||
    boundAttempt < 1 ||
    !Number.isSafeInteger(boundCancelEpoch) ||
    boundCancelEpoch < 0
  ) {
    return {
      ok: false,
      saved: 0,
      requeued: 0,
      error: 'waitpoint has no valid task/attempt binding',
    };
  }
  // Encrypt transient input before changing any durable state. Then atomically
  // claim OPEN -> RESOLVED before a value can be promoted to verified memory;
  // a stale/duplicate response therefore cannot mutate CandidateAnswer or
  // requeue a task.
  const resolutionAnswers = answers.map((answer) => answer.transient
    ? sealTransientAnswer(answer.label, answer.value)
    : {
        label: answer.label,
        value: answer.value.slice(0, 500),
        transient: false,
      });
  const now = new Date();
  const resolution = {
    confirmed: true,
    mode: 'answered_inline',
    answeredLabels: answers.map((a) => a.label),
    answers: resolutionAnswers,
  };
  let boundTask: { id: string; apply_run_id: string };
  try {
    boundTask = await prisma.$transaction(async (tx) => {
      const task = await tx.applyTask.findFirst({
        where: {
          id: boundTaskId,
          user_id: userId,
          job_id: wp.job_key,
          attempt_count: boundAttempt,
          cancel_epoch: boundCancelEpoch,
          status: { in: REQUEUE_AFTER_INPUT_STATUSES },
        },
        select: { id: true, apply_run_id: true },
      });
      if (!task) throw new StaleWaitpointBindingError();

      const claimed = await tx.waitpoint.updateMany({
        where: {
          id: wp.id,
          user_id: userId,
          job_key: wp.job_key,
          kind: 'ANSWER_QUESTION',
          status: 'OPEN',
          OR: [{ expires_at: null }, { expires_at: { gt: now } }],
        },
        data: {
          status: 'RESOLVED',
          resolution,
          resolved_at: now,
        },
      });
      if (claimed.count !== 1) throw new StaleWaitpointBindingError();

      // Persist reusable truth in the same transaction as resolving the
      // waitpoint and requeueing its exact fenced task. This prevents a worker
      // from observing QUEUED before the verified answer exists, and prevents a
      // cancellation race from promoting a stale answer into candidate memory.
      const fresh = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { preferences_json: true },
      });
      const prefs = parsePreferences(fresh.preferences_json);
      const profile = { ...prefs.apply_profile };
      const answeredKeys = new Set<string>();
      const reusableAnswers = answers.filter((answer) => !answer.transient);
      for (const answer of reusableAnswers) {
        const key = slug(answer.label);
        if (!key) continue;
        profile[key] = answer.value.slice(0, 300);
        answeredKeys.add(key);
        await upsertCandidateAnswer({
          userId,
          question: answer.label,
          answer: answer.value.slice(0, 500),
          source: 'waitpoint_manual',
          verified: true,
          confidence: 1,
        }, tx);
      }
      if (answeredKeys.size > 0) {
        const remainingRequests = prefs.apply_requests.filter(
          (request) => !answeredKeys.has(request.key) && !answeredKeys.has(slug(request.label)),
        );
        const next = sanitizePreferences(
          { apply_profile: profile, apply_requests: remainingRequests },
          prefs,
        );
        await tx.user.update({
          where: { id: userId },
          data: { preferences_json: JSON.stringify(next) },
        });
      }

      const requeued = await tx.applyTask.updateMany({
        where: {
          id: task.id,
          user_id: userId,
          job_id: wp.job_key,
          attempt_count: boundAttempt,
          cancel_epoch: boundCancelEpoch,
          status: { in: REQUEUE_AFTER_INPUT_STATUSES },
        },
        data: {
          status: ApplyTaskStatus.QUEUED,
          phase: 'ANSWERED_INLINE_RETRY',
          attempt_count: 0,
          attempt_phase: null,
          phase_attempt_count: 0,
          phase_started_at: null,
          phase_deadline_at: null,
          next_attempt_at: now,
          lease_until: null,
          worker_id: null,
          last_error: null,
        },
      });
      if (requeued.count !== 1) throw new StaleWaitpointBindingError();

      const jobUpdated = await tx.job.updateMany({
        where: {
          id: wp.job_key,
          user_id: userId,
          status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] },
        },
        data: { status: 'APPROVED', last_error: null, next_retry_at: null },
      });
      if (jobUpdated.count !== 1) throw new StaleWaitpointBindingError();
      return task;
    });
  } catch (error) {
    if (!(error instanceof StaleWaitpointBindingError)) throw error;
    return {
      ok: false,
      saved: 0,
      requeued: 0,
      error: error.message,
    };
  }
  await recordEvent({
    jobKey: wp.job_key,
    type: JobEventType.WAITPOINT_RESOLVED,
    payload: { waitpoint_id: wp.id, kind: wp.kind },
    source: 'human',
  });

  await resumeParentAutopilotRuns([boundTask.apply_run_id]);
  await refreshApplyRunCounts(boundTask.apply_run_id);
  await recordEvent({
    jobKey: wp.job_key,
    type: JobEventType.QUEUED,
    payload: { reason: 'answered_inline', waitpointId: wp.id, answered: answers.map((a) => a.label), transient: answers.filter((a) => a.transient).map((a) => a.label) },
    source: 'human',
  });

  return { ok: true, saved: answers.length, requeued: 1, jobKey: wp.job_key };
}

/** The user's most recent open ANSWER_QUESTION blocker — the one a Telegram reply answers. */
export async function latestOpenQuestion(userId: string): Promise<{ id: string; job_key: string; prompt: unknown } | null> {
  return prisma.waitpoint.findFirst({
    where: { user_id: userId, status: 'OPEN', kind: 'ANSWER_QUESTION' },
    orderBy: { created_at: 'desc' },
    select: { id: true, job_key: true, prompt: true },
  });
}
