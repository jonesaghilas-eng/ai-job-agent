import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  return withUser(async () => {
    const runs = await prisma.applyRun.findMany({
      orderBy: { started_at: 'desc' },
      take: 10,
      include: { tasks: { orderBy: { updated_at: 'desc' }, take: 100 } },
    });
    const jobIds = [...new Set(runs.flatMap((run) => run.tasks.map((task) => task.job_id)))];
    const jobs = await prisma.job.findMany({
      where: { id: { in: jobIds } },
      select: { id: true, title: true, company: true, status: true, apply_target: true, url: true },
    });
    const jobsById = new Map(jobs.map((job) => [job.id, job]));
    return NextResponse.json({
      success: true,
      runs: runs.map((run) => ({
        ...run,
        tasks: run.tasks.map((task) => ({ ...task, job: jobsById.get(task.job_id) ?? null })),
      })),
    });
  });
}

