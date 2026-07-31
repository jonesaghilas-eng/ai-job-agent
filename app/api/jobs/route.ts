import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { logger } from '@/lib/logger';

const DEFAULT_TAKE = 200;
const MAX_TAKE = 500;

export async function GET(req: Request) {
  try {
    return await withUser(async (user) => {
      const url = new URL(req.url);
      const take = Math.min(Math.max(Number(url.searchParams.get('take') ?? DEFAULT_TAKE), 1), MAX_TAKE);
      const skip = Math.max(Number(url.searchParams.get('skip') ?? 0), 0);
      const applicationsOnly = url.searchParams.get('scope') === 'applications';
      const applicationJobIds = applicationsOnly
        ? new Set((await Promise.all([
            prisma.application.findMany({ where: { user_id: user.id }, select: { job_id: true } }),
            prisma.applyTask.findMany({ where: { user_id: user.id }, select: { job_id: true } }),
            prisma.submissionIntent.findMany({ where: { user_id: user.id }, select: { job_key: true } }),
          ])).flatMap((rows) => rows.map((row) => 'job_id' in row ? row.job_id : row.job_key)))
        : null;
      const jobWhere = applicationsOnly
        ? { user_id: user.id, id: { in: [...(applicationJobIds ?? new Set<string>())] } }
        : { user_id: user.id };

      // Only select columns needed for the list view — full `description` is
      // fetched on demand by the job drawer. This keeps the payload small
      // (was 3.3MB with 954 jobs, now ~200KB).
      const [jobs, total] = await Promise.all([
        prisma.job.findMany({
          where: jobWhere,
          select: {
            id: true,
            user_id: true,
            run_id: true,
            title: true,
            company: true,
            url: true,
            location: true,
            score: true,
            strategy_json: true,
            apply_method: true,
            apply_target: true,
            status: true,
            retry_count: true,
            next_retry_at: true,
            last_error: true,
            created_at: true,
            updated_at: true,
            applications: { select: { id: true, status: true, cover_letter: true } },
          },
          orderBy: { created_at: 'desc' },
          skip,
          take,
        }),
        prisma.job.count({ where: jobWhere }),
      ]);

      const jobKeys = jobs.map((job) => job.id);
      const [latestErrors, recentEvents, latestReports, verifiedTasks, verifiedIntents] = await Promise.all([
        prisma.jobEvent.findMany({
          where: { user_id: user.id, job_key: { in: jobKeys }, type: 'ERROR' },
          orderBy: [{ job_key: 'asc' }, { occurred_at: 'desc' }],
          distinct: ['job_key'],
          select: { job_key: true, payload: true, occurred_at: true, source: true },
        }),
        prisma.jobEvent.findMany({
          where: { user_id: user.id, job_key: { in: jobKeys }, type: { in: ['QUEUED', 'WORKER_STEP', 'WAITPOINT_CREATED', 'WAITPOINT_RESOLVED', 'SUBMITTED', 'ERROR'] } },
          orderBy: { occurred_at: 'desc' },
          take: 500,
          select: { job_key: true, type: true, payload: true, occurred_at: true, source: true },
        }),
        prisma.jobEvent.findMany({
          where: { user_id: user.id, job_key: { in: jobKeys }, type: 'WORKER_STEP' },
          orderBy: { occurred_at: 'desc' },
          take: 200,
          select: { job_key: true, type: true, payload: true, occurred_at: true, source: true },
        }),
        prisma.applyTask.findMany({
          where: { job_id: { in: jobKeys }, status: 'SUBMITTED_VERIFIED' },
          select: { job_id: true },
        }),
        prisma.submissionIntent.findMany({
          where: { job_key: { in: jobKeys }, status: 'VERIFIED' },
          select: { job_key: true },
        }),
      ]);
      const verifiedJobKeys = new Set([
        ...verifiedTasks.map((task) => task.job_id),
        ...verifiedIntents.map((intent) => intent.job_key),
      ]);
      const recentByJob = new Map<string, typeof recentEvents>();
      for (const event of recentEvents) {
        const list = recentByJob.get(event.job_key) ?? [];
        if (list.length < 20) {
          list.push(event);
          recentByJob.set(event.job_key, list);
        }
      }
      for (const report of latestReports) {
        const payload = report.payload as Record<string, unknown> | null;
        if (payload?.step !== 'Slutrapport') continue;
        const list = recentByJob.get(report.job_key) ?? [];
        const exists = list.some((event) => event.occurred_at.getTime() === report.occurred_at.getTime() && event.type === report.type);
        if (!exists) {
          list.push(report);
          list.sort((a, b) => b.occurred_at.getTime() - a.occurred_at.getTime());
          recentByJob.set(report.job_key, list.slice(0, 21));
        }
      }
      const latestErrorByJob = new Map<string, (typeof latestErrors)[number]>();
      for (const event of latestErrors) {
        if (!latestErrorByJob.has(event.job_key)) latestErrorByJob.set(event.job_key, event);
      }

      const enriched = jobs.map((job) => {
        const latest = latestErrorByJob.get(job.id);
        const submission_verification = verifiedJobKeys.has(job.id)
          ? 'VERIFIED'
          : job.status === 'APPLIED'
            ? 'HISTORICAL_UNVERIFIED'
            : 'NONE';
        return latest
          ? {
              ...job,
              description: '', // fetched on demand by the drawer
              submission_verification,
              latest_error: {
                payload: latest.payload,
                occurred_at: latest.occurred_at,
                source: latest.source,
              },
              recent_events: recentByJob.get(job.id) ?? [],
            }
          : { ...job, description: '', submission_verification, recent_events: recentByJob.get(job.id) ?? [] };
      });

      return NextResponse.json({ success: true, jobs: enriched, take, skip, total });
    });
  } catch (error) {
    logger.error('Error fetching jobs:', { error: error instanceof Error ? error.message : String(error) });
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
