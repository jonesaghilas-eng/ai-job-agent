import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { resolveWaitpoint } from '@/lib/waitpoint';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { ApplyTaskStatus, REQUEUE_AFTER_INPUT_STATUSES, refreshApplyRunCounts, resumeParentAutopilotRuns } from '@/lib/apply/run';
import { recordEvent, JobEventType } from '@/lib/events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9åäö]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
const TRANSIENT_ANSWER = /verifieringskod|bekräftelsekod|engångskod|e-?postkod|sms[-\s]?kod|2fa|mfa|magic link|login|konto|kod|code|bankid/i;

/**
 * Answer a blocked question with REAL information instead of a blind confirm:
 * the answers land in the user's reusable Application Info (so every future
 * application knows them too), the waitpoint resolves, and the job is requeued
 * so the worker retries WITH the new facts.
 */
export async function POST(req: Request) {
  let body: { id?: string; answers?: Array<{ label?: string; value?: string; transient?: boolean }> };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const answers = (body.answers ?? [])
    .map((a) => ({ label: (a.label ?? '').trim(), value: (a.value ?? '').trim(), transient: a.transient === true || TRANSIENT_ANSWER.test(a.label ?? '') }))
    .filter((a) => a.label && a.value)
    .slice(0, 30);
  if (!body.id || answers.length === 0) {
    return NextResponse.json({ success: false, error: 'Missing waitpoint id or answers' }, { status: 400 });
  }

  try {
    return await withUser(async (user) => {
      const wp = await prisma.waitpoint.findUnique({
        where: { id: body.id },
        select: { id: true, job_key: true, status: true, kind: true },
      });
      if (!wp) return NextResponse.json({ success: false, error: 'Waitpoint not found' }, { status: 404 });

      // 1. Persist reusable truthful answers into the profile map. Verification
      // codes/magic links are transient and travel only with this retry.
      const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { preferences_json: true } });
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
      const next = sanitizePreferences({ apply_profile: profile, apply_requests: remainingRequests }, prefs);
      if (answeredKeys.size > 0) {
        await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(next) } });
      }

      // 2. Resolve the waitpoint with the answers on record (idempotent-safe).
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

      // 3. Requeue the job so the worker retries WITH the new facts.
      const tasks = await prisma.applyTask.findMany({
        where: { job_id: wp.job_key, status: { in: REQUEUE_AFTER_INPUT_STATUSES } },
        select: { id: true, apply_run_id: true },
      });
      if (tasks.length > 0) {
        await prisma.applyTask.updateMany({
          where: { id: { in: tasks.map((t) => t.id) } },
          data: {
            status: ApplyTaskStatus.QUEUED,
            phase: 'ANSWERED_INLINE_RETRY',
            next_attempt_at: new Date(),
            lease_until: null,
            worker_id: null,
            last_error: null,
            attempt_count: 0,
            attempt_phase: null,
            phase_attempt_count: 0,
            phase_started_at: null,
            phase_deadline_at: null,
          },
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

      return NextResponse.json({ success: true, saved: answers.length, requeued: tasks.length });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'answer failed';
    return NextResponse.json({ success: false, error: message }, { status: message === 'UNAUTHENTICATED' ? 401 : 500 });
  }
}
