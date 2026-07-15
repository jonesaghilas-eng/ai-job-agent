import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { createAutopilotRun, enqueueJobsIntoAutopilotRun } from '@/lib/autopilot/service';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Legacy adapter for "Bedöm väntande". It only enqueues durable evaluation
 * tasks; the worker owns scoring and survives navigation, sleep and restarts.
 */
export async function POST() {
  return withUser(async (user) => {
    if (!user.cv_text.trim()) {
      return NextResponse.json({ success: false, error: 'Lägg till ditt CV först.' }, { status: 400 });
    }
    const jobs = await prisma.job.findMany({
      where: {
        OR: [
          { status: 'FETCHED' },
          { status: 'RETRY_PENDING', next_retry_at: { lte: new Date() } },
        ],
      },
      orderBy: { created_at: 'asc' },
      select: { id: true },
    });
    if (jobs.length === 0) {
      return NextResponse.json({ success: true, durable: true, queued: 0, scored: 0, failed: 0, remaining: 0 });
    }

    let active = await prisma.autopilotRun.findFirst({
      where: { status: { in: ['PLANNING', 'RUNNING', 'PAUSED'] } },
      orderBy: { created_at: 'desc' },
    });
    if (!active) {
      const created = await createAutopilotRun(user, {
        goal: 'Poängsätt väntande jobb och fortsätt kvalitetsurvalet',
        durationMinutes: 60,
      });
      active = created;
    }
    if (!active) return NextResponse.json({ success: false, error: 'Kunde inte skapa Autopilotuppdraget' }, { status: 500 });

    const result = await enqueueJobsIntoAutopilotRun(active.id, jobs.map((job) => job.id), { manualPriority: false });
    return NextResponse.json({
      success: true,
      durable: true,
      run_id: active.id,
      queued: result.queued,
      scored: 0,
      failed: 0,
      remaining: 0,
    }, { status: 202 });
  });
}
