import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withUser(async () => {
    // Mission/TaskAttempt were removed in v3.1; this route now looks up runs directly.
    const apply = await prisma.applyRun.findUnique({
      where: { id },
      include: { tasks: { orderBy: { created_at: 'asc' } } },
    });
    if (apply) {
      const jobs = await prisma.job.findMany({
        where: { id: { in: apply.tasks.map((t) => t.job_id) } },
        select: { id: true, title: true, company: true, status: true, score: true },
      });
      const byId = new Map(jobs.map((j) => [j.id, j]));
      return NextResponse.json({
        success: true,
        mission: {
          id: apply.id,
          type: 'APPLY',
          status: apply.status,
          startedAt: apply.started_at,
          endedAt: apply.ended_at,
          applyRun: {
            id: apply.id,
            status: apply.status,
            mode: apply.mode,
            speedProfile: apply.speed_profile,
            totals: {
              total: apply.total,
              verified: apply.submitted_count,
              unverified: apply.unverified_count,
              blocked: apply.blocked_count,
              failed: apply.failed_count,
            },
            tasks: apply.tasks.map((task) => ({ ...task, job: byId.get(task.job_id) ?? null })),
          },
        },
      });
    }

    const search = await prisma.agentRun.findUnique({ where: { id } });
    if (search) {
      return NextResponse.json({
        success: true,
        mission: {
          id: search.id,
          type: 'SEARCH',
          status: search.status,
          startedAt: search.started_at,
          endedAt: search.ended_at,
          searchRun: {
            id: search.id,
            status: search.status,
            fetched: search.jobs_fetched,
            scored: search.jobs_scored,
            drafted: search.jobs_ranked,
            cursor: search.cursor_state,
          },
        },
      });
    }

    return NextResponse.json({ success: false, error: 'Mission not found' }, { status: 404 });
  });
}
