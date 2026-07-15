import { prisma } from '../db';
import { resolveWaitpoint } from '../waitpoint';
import { parsePreferences, sanitizePreferences } from '../preferences';
import { ApplyTaskStatus, REQUEUE_AFTER_INPUT_STATUSES, refreshApplyRunCounts, resumeParentAutopilotRuns } from './run';
import { recordEvent, JobEventType } from '../events';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9åäö]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
const TRANSIENT_ANSWER = /verifieringskod|bekräftelsekod|engångskod|e-?postkod|sms[-\s]?kod|2fa|mfa|magic link|login|konto|kod|code|bankid/i;

export type WaitpointAnswer = { label: string; value: string; transient?: boolean };

/**
 * Answer a blocked question with real info, resolve the waitpoint, and requeue the
 * job so the worker retries with the new facts. Shared by the in-app inline form
 * AND the Telegram reply handler, so the user can answer from either place.
 * Reusable answers persist to the profile; verification codes stay transient.
 */
export async function answerWaitpoint(userId: string, waitpointId: string, rawAnswers: WaitpointAnswer[]): Promise<{ ok: boolean; saved: number; requeued: number; jobKey?: string; error?: string }> {
  const answers = rawAnswers
    .map((a) => ({ label: (a.label ?? '').trim(), value: (a.value ?? '').trim(), transient: a.transient === true || TRANSIENT_ANSWER.test(a.label ?? '') }))
    .filter((a) => a.label && a.value)
    .slice(0, 30);
  if (answers.length === 0) return { ok: false, saved: 0, requeued: 0, error: 'no answers' };

  const wp = await prisma.waitpoint.findFirst({
    where: { id: waitpointId, user_id: userId },
    select: { id: true, job_key: true, status: true, kind: true },
  });
  if (!wp) return { ok: false, saved: 0, requeued: 0, error: 'waitpoint not found' };

  const fresh = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { preferences_json: true } });
  const prefs = parsePreferences(fresh.preferences_json);
  const profile = { ...prefs.apply_profile };
  const answeredKeys = new Set<string>();
  for (const a of answers.filter((answer) => !answer.transient)) {
    const key = slug(a.label);
    if (!key) continue;
    profile[key] = a.value.slice(0, 300);
    answeredKeys.add(key);
  }
  const remainingRequests = prefs.apply_requests.filter((r) => !answeredKeys.has(r.key) && !answeredKeys.has(slug(r.label)));
  if (answeredKeys.size > 0) {
    const next = sanitizePreferences({ apply_profile: profile, apply_requests: remainingRequests }, prefs);
    await prisma.user.update({ where: { id: userId }, data: { preferences_json: JSON.stringify(next) } });
  }

  if (wp.status === 'OPEN') {
    await resolveWaitpoint({
      id: wp.id,
      resolution: {
        confirmed: true,
        mode: 'answered_inline',
        answeredLabels: answers.map((a) => a.label),
        answers: answers.map((a) => ({ label: a.label, value: a.value.slice(0, 500), transient: a.transient })),
      },
    });
  }

  const tasks = await prisma.applyTask.findMany({
    where: { job_id: wp.job_key, status: { in: REQUEUE_AFTER_INPUT_STATUSES } },
    select: { id: true, apply_run_id: true },
  });
  if (tasks.length > 0) {
    await prisma.applyTask.updateMany({
      where: { id: { in: tasks.map((t) => t.id) } },
      data: { status: ApplyTaskStatus.QUEUED, phase: 'ANSWERED_INLINE_RETRY', attempt_count: 0, attempt_phase: null, phase_attempt_count: 0, phase_started_at: null, phase_deadline_at: null, next_attempt_at: new Date(), lease_until: null, worker_id: null, last_error: null },
    });
    const applyRunIds = [...new Set(tasks.map((task) => task.apply_run_id))];
    await resumeParentAutopilotRuns(applyRunIds);
    await Promise.all(applyRunIds.map((runId) => refreshApplyRunCounts(runId)));
  }
  await prisma.job.updateMany({
    where: { id: wp.job_key, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
    data: { status: 'APPROVED', last_error: null, next_retry_at: null },
  });
  await recordEvent({
    jobKey: wp.job_key,
    type: JobEventType.QUEUED,
    payload: { reason: 'answered_inline', waitpointId: wp.id, answered: answers.map((a) => a.label), transient: answers.filter((a) => a.transient).map((a) => a.label) },
    source: 'human',
  });

  return { ok: true, saved: answers.length, requeued: tasks.length, jobKey: wp.job_key };
}

/** The user's most recent open ANSWER_QUESTION blocker — the one a Telegram reply answers. */
export async function latestOpenQuestion(userId: string): Promise<{ id: string; job_key: string; prompt: unknown } | null> {
  return prisma.waitpoint.findFirst({
    where: { user_id: userId, status: 'OPEN', kind: 'ANSWER_QUESTION' },
    orderBy: { created_at: 'desc' },
    select: { id: true, job_key: true, prompt: true },
  });
}
