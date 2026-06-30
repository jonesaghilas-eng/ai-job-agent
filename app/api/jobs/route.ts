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

      const latestErrors = await prisma.jobEvent.findMany({
        where: { user_id: user.id, job_key: { in: jobs.map((job) => job.id) }, type: 'ERROR' },
        orderBy: { occurred_at: 'desc' },
        select: { job_key: true, payload: true, occurred_at: true, source: true },
      });
      const latestErrorByJob = new Map<string, (typeof latestErrors)[number]>();
      for (const event of latestErrors) {
        if (!latestErrorByJob.has(event.job_key)) latestErrorByJob.set(event.job_key, event);
      }

      const enriched = jobs.map((job) => {
        const latest = latestErrorByJob.get(job.id);
        return latest
          ? {
              ...job,
              latest_error: {
                payload: latest.payload,
                occurred_at: latest.occurred_at,
                source: latest.source,
              },
            }
          : job;
      });

      return NextResponse.json({ success: true, jobs: enriched });
    });
  } catch (error) {
    console.error("Error fetching jobs:", error);
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
