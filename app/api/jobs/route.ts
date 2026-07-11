import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

export async function GET() {
  try {
    return await withUser(async (user) => {
      const jobs = await prisma.job.findMany({
        where: { user_id: user.id },
        include: {
          applications: true,
        },
        orderBy: {
          created_at: 'desc',
        },
      });

      const jobKeys = jobs.map((job) => job.id);
      const [latestErrors, recentEvents, latestReports, verifiedTasks, verifiedIntents, verifiedEvents] = await Promise.all([
        prisma.jobEvent.findMany({
          where: { user_id: user.id, job_key: { in: jobKeys }, type: 'ERROR' },
          orderBy: { occurred_at: 'desc' },
          select: { job_key: true, payload: true, occurred_at: true, source: true },
        }),
        prisma.jobEvent.findMany({
          where: { user_id: user.id, job_key: { in: jobKeys }, type: { in: ['QUEUED', 'WORKER_STEP', 'WAITPOINT_CREATED', 'WAITPOINT_RESOLVED', 'SUBMITTED', 'ERROR'] } },
          orderBy: { occurred_at: 'desc' },
          take: 500,
          select: { job_key: true, type: true, payload: true, occurred_at: true, source: true },
        }),
        prisma.jobEvent.findMany({
          where: { user_id: user.id, job_key: { in: jobKeys }, type: 'WORKER_STEP', payload: { path: ['step'], equals: 'Slutrapport' } },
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
        prisma.jobEvent.findMany({
          where: {
            job_key: { in: jobKeys },
            OR: [
              { type: 'SUBMITTED' },
              { source: 'gmail-confirmation' },
            ],
          },
          select: { job_key: true },
        }),
      ]);
      const verifiedJobKeys = new Set([
        ...verifiedTasks.map((task) => task.job_id),
        ...verifiedIntents.map((intent) => intent.job_key),
        ...verifiedEvents.map((event) => event.job_key),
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
              submission_verification,
              latest_error: {
                payload: latest.payload,
                occurred_at: latest.occurred_at,
                source: latest.source,
              },
              recent_events: recentByJob.get(job.id) ?? [],
            }
          : { ...job, submission_verification, recent_events: recentByJob.get(job.id) ?? [] };
      });

      return NextResponse.json({ success: true, jobs: enriched });
    });
  } catch (error) {
    console.error("Error fetching jobs:", error);
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
