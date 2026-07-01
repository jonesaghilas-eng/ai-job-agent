import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withUser(async () => {
    const run = await prisma.applyRun.findUnique({
      where: { id },
      include: { tasks: { orderBy: [{ status: 'asc' }, { updated_at: 'desc' }] } },
    });
    if (!run) return NextResponse.json({ success: false, error: 'Run not found' }, { status: 404 });

    const jobs = await prisma.job.findMany({
      where: { id: { in: run.tasks.map((t) => t.job_id) } },
      select: { id: true, title: true, company: true, score: true, status: true, apply_target: true, url: true },
    });
    const jobsById = new Map(jobs.map((job) => [job.id, job]));
    const tasks = run.tasks.map((task) => ({ ...task, job: jobsById.get(task.job_id) ?? null }));
    return NextResponse.json({ success: true, run: { ...run, tasks } });
  });
}

