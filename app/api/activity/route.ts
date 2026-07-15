import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { isHardHumanWaitpoint } from '@/lib/waitpoint';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The live view only renders these compact fields. Keeping large diagnostics,
 * screenshots and answer snapshots out of this high-frequency endpoint avoids
 * turning an open dashboard tab into a continuous DB poll.
 */
function activityPayload(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const source = payload as Record<string, unknown>;
  const compact: Record<string, unknown> = {};
  for (const key of ['step', 'detail', 'error', 'angle', 'score', 'provider', 'status']) {
    const value = source[key];
    if (typeof value === 'string') compact[key] = value.slice(0, 700);
    else if (typeof value === 'number' || typeof value === 'boolean') compact[key] = value;
  }
  return Object.keys(compact).length > 0 ? compact : null;
}

/**
 * Live activity feed for the visualizer: what the agent/worker is doing RIGHT NOW.
 *  - activeRun: the in-flight run's phase + note + running counts (the "searching"
 *    state) read from the AgentRun cursor — so search isn't a black box.
 *  - feed: the most recent JobEvents (scored, drafted, queued, waitpoints,
 *    submitted, errors) joined with job titles, newest first.
 * Polled every couple of seconds by the LiveActivity component.
 */
export async function GET() {
  try {
    return await withUser(async () => {
      const now = new Date();
      const [run, events, openWaitpoints, approvedForms, inFlightSubmissions, deadLetters, liveLeases, taskCounts, currentTasks] = await Promise.all([
        prisma.agentRun.findFirst({
          where: { status: 'RUNNING' },
          orderBy: { started_at: 'desc' },
          select: {
            cursor_state: true, jobs_fetched: true, jobs_scored: true, jobs_ranked: true, started_at: true,
          },
        }),
        prisma.jobEvent.findMany({
          orderBy: { occurred_at: 'desc' },
          take: 25,
          select: { id: true, job_key: true, type: true, payload: true, source: true, occurred_at: true },
        }),
        prisma.waitpoint.findMany({
          where: { status: 'OPEN', kind: { in: ['ANSWER_QUESTION', 'SOLVE_CAPTCHA'] } },
          select: { kind: true, prompt: true },
          take: 100,
        }),
        prisma.job.count({
          where: {
            status: 'APPROVED',
            apply_method: { in: ['FORM', 'EXTERNAL'] },
            apply_target: { not: null },
          },
        }),
        prisma.submissionIntent.count({ where: { status: { in: ['IN_FLIGHT', 'RECOVERING'] } } }),
        prisma.deadLetter.count({ where: { resolved_at: null } }),
        // "Actually working RIGHT NOW" = a task a worker holds with a LIVE lease.
        // A stale/expired lease means the worker died mid-job, not that it's busy —
        // this is what stops the "Webb-agent arbetar" spinner from running forever.
        prisma.applyTask.count({ where: { status: 'BROWSER_RUNNING', lease_until: { gt: now } } }),
        prisma.applyTask.groupBy({ by: ['status'], _count: { _all: true } }).catch(() => []),
        prisma.applyTask.findMany({
          where: { status: { in: ['BROWSER_RUNNING', 'QUEUED', 'RETRY_SCHEDULED', 'BLOCKED_HUMAN', 'SUBMIT_UNVERIFIED'] } },
          orderBy: { updated_at: 'desc' },
          take: 20,
          select: {
            id: true,
            job_id: true,
            status: true,
            phase: true,
            provider: true,
            attempt_count: true,
            updated_at: true,
          },
        }).catch(() => null),
      ]);

      const jobIds = [...new Set(events.map((e) => e.job_key))];
      const taskPriority = ['BROWSER_RUNNING', 'RETRY_SCHEDULED', 'QUEUED', 'SUBMIT_UNVERIFIED', 'BLOCKED_HUMAN'];
      const currentTask = [...(currentTasks ?? [])].sort(
        (a, b) => taskPriority.indexOf(a.status) - taskPriority.indexOf(b.status) || b.updated_at.getTime() - a.updated_at.getTime(),
      )[0] ?? null;
      const jobs = jobIds.length
        ? await prisma.job.findMany({ where: { id: { in: jobIds } }, select: { id: true, title: true, company: true } })
        : [];
      const jmap = new Map(jobs.map((j) => [j.id, j]));
      const currentTaskJob = currentTask
        ? await prisma.job.findUnique({
            where: { id: currentTask.job_id },
            select: { id: true, title: true, company: true, status: true },
          }).catch(() => null)
        : null;
      const counts = Object.fromEntries(taskCounts.map((r) => [r.status, r._count._all])) as Record<string, number | undefined>;

      const feed = events.map((e) => ({
        id: e.id,
        type: e.type,
        source: e.source,
        at: e.occurred_at,
        title: jmap.get(e.job_key)?.title ?? null,
        company: jmap.get(e.job_key)?.company ?? null,
        payload: activityPayload(e.payload),
      }));

      let phase: string | null = null;
      let note: string | null = null;
      if (run?.cursor_state) {
        try {
          const c = JSON.parse(run.cursor_state) as { phase?: string; note?: string };
          phase = c.phase ?? null;
          note = c.note ?? null;
        } catch {
          // non-JSON cursor — ignore
        }
      }

      return NextResponse.json({
        success: true,
        activeRun: run
          ? { phase, note, fetched: run.jobs_fetched, scored: run.jobs_scored, ranked: run.jobs_ranked, startedAt: run.started_at }
          : null,
        worker: {
          queued: approvedForms,
          active: inFlightSubmissions,
          // busy = a worker is genuinely processing a job right now (live lease).
          // The UI's "arbetar" spinner keys on THIS, not on backlog/stale counts.
          busy: liveLeases > 0,
          waiting: openWaitpoints.filter(isHardHumanWaitpoint).length,
          failed: deadLetters,
          tasks: {
            queued: (counts.QUEUED ?? 0) + (counts.RETRY_SCHEDULED ?? 0),
            running: counts.BROWSER_RUNNING ?? 0,
            retrying: counts.RETRY_SCHEDULED ?? 0,
            blocked: counts.BLOCKED_HUMAN ?? 0,
            unverified: counts.SUBMIT_UNVERIFIED ?? 0,
            verified: counts.SUBMITTED_VERIFIED ?? 0,
            failed: counts.FAILED ?? 0,
          },
          currentTask: currentTask
            ? {
                id: currentTask.id,
                status: currentTask.status,
                phase: currentTask.phase,
                provider: currentTask.provider,
                attemptCount: currentTask.attempt_count,
                updatedAt: currentTask.updated_at,
                job: currentTaskJob,
              }
            : null,
        },
        feed,
      }, { headers: { 'Cache-Control': 'max-age=1, stale-while-revalidate=2' } });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Activity failed';
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
