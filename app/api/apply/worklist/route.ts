import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { ApplyTaskStatus } from '@/lib/apply/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The worker's ORDERED work list — the transparency view the activity feed can't
 * give: what runs NOW, what waits (in the exact order the worker will claim it),
 * and what finished recently with its quality report.
 */
export async function GET() {
  try {
    return await withUser(async (user) => {
      const tasks = await prisma.applyTask.findMany({
        where: {
          user_id: user.id,
          OR: [
            { status: { in: [ApplyTaskStatus.BROWSER_RUNNING, ApplyTaskStatus.QUEUED, ApplyTaskStatus.RETRY_SCHEDULED, ApplyTaskStatus.BLOCKED_HUMAN] } },
            { updated_at: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
          ],
        },
        // Same ordering the claim route uses, so "Väntar" shows the true turordning.
        orderBy: [{ updated_at: 'asc' }],
        take: 60,
        select: {
          id: true, job_id: true, status: true, phase: true, attempt_count: true,
          next_attempt_at: true, updated_at: true, last_error: true,
        },
      });
      const jobs = await prisma.job.findMany({
        where: { id: { in: [...new Set(tasks.map((t) => t.job_id))] } },
        select: { id: true, title: true, company: true, status: true },
      });
      const jobById = new Map(jobs.map((j) => [j.id, j]));
      // Latest quality report per job (the worker's Slutrapport event).
      const reports = await prisma.jobEvent.findMany({
        where: { job_key: { in: tasks.map((t) => t.job_id) }, type: 'WORKER_STEP', payload: { path: ['step'], equals: 'Slutrapport' } },
        orderBy: { occurred_at: 'desc' },
        take: 100,
        select: { job_key: true, payload: true, occurred_at: true },
      });
      const reportByJob = new Map<string, string>();
      const answersByJob = new Map<string, Array<{ q: string; a: string }>>();
      for (const r of reports) {
        if (reportByJob.has(r.job_key)) continue;
        const payload = r.payload as Record<string, unknown> | null;
        const detail = payload?.detail;
        if (typeof detail === 'string') reportByJob.set(r.job_key, detail);
        const answers = (payload?.data as Record<string, unknown> | undefined)?.answers;
        if (Array.isArray(answers)) {
          answersByJob.set(
            r.job_key,
            answers
              .filter((x): x is { q: string; a: string } => Boolean(x && typeof x === 'object' && typeof (x as { q?: unknown }).q === 'string' && typeof (x as { a?: unknown }).a === 'string'))
              .slice(0, 40),
          );
        }
      }

      const enrich = (t: (typeof tasks)[number]) => ({
        taskId: t.id,
        jobId: t.job_id,
        jobKey: t.job_id,
        title: jobById.get(t.job_id)?.title ?? null,
        company: jobById.get(t.job_id)?.company ?? null,
        jobStatus: jobById.get(t.job_id)?.status ?? null,
        status: t.status,
        phase: t.phase,
        attempts: t.attempt_count,
        nextAttemptAt: t.next_attempt_at,
        updatedAt: t.updated_at,
        lastError: t.last_error,
        report: reportByJob.get(t.job_id) ?? null,
        answers: answersByJob.get(t.job_id) ?? [],
      });

      // ONE row per job everywhere — retries/recycled tasks made the same job show
      // up three times, which read as chaos. Keep the most recently updated task.
      const dedupeByJob = (list: typeof tasks) => {
        const byJob = new Map<string, (typeof tasks)[number]>();
        for (const t of list) {
          const prev = byJob.get(t.job_id);
          if (!prev || t.updated_at > prev.updated_at) byJob.set(t.job_id, t);
        }
        return [...byJob.values()];
      };
      const running = dedupeByJob(tasks.filter((t) => t.status === ApplyTaskStatus.BROWSER_RUNNING)).map(enrich);
      const activeJobIds = new Set(running.map((r) => r.jobKey));
      const waiting = dedupeByJob(tasks.filter((t) => t.status === ApplyTaskStatus.QUEUED || t.status === ApplyTaskStatus.RETRY_SCHEDULED))
        .filter((t) => !activeJobIds.has(t.job_id))
        .map(enrich);
      const blocked = dedupeByJob(tasks.filter((t) => t.status === ApplyTaskStatus.BLOCKED_HUMAN)).map(enrich);
      const terminal: string[] = [ApplyTaskStatus.SUBMITTED_VERIFIED, ApplyTaskStatus.SUBMIT_UNVERIFIED, ApplyTaskStatus.FAILED, ApplyTaskStatus.SKIPPED];
      const finished = dedupeByJob(tasks.filter((t) => terminal.includes(t.status)))
        // A job that's running/queued again should not ALSO appear as finished.
        .filter((t) => !activeJobIds.has(t.job_id) && !waiting.some((w) => w.jobKey === t.job_id))
        .sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime())
        .map(enrich);

      return NextResponse.json({ success: true, running, waiting, blocked, finished });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'worklist failed';
    return NextResponse.json({ success: false, error: message }, { status: message === 'UNAUTHENTICATED' ? 401 : 500 });
  }
}
