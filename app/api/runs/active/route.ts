import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The most recent run with its live phase + counts, for the session progress UI. */
export async function GET() {
  return withUser(async () => {
    const run = await prisma.agentRun.findFirst({ orderBy: { started_at: 'desc' } });

    // Live activity feed: the most recently touched jobs (auto-scoped to the user)
    // so the UI can show exactly what the agent is doing/did, with scores.
    const recent = await prisma.job.findMany({
      orderBy: { updated_at: 'desc' },
      take: 8,
      select: { id: true, title: true, company: true, score: true, status: true, updated_at: true },
    });

    if (!run) return NextResponse.json({ run: null, recent });

    let phase = 'FETCH';
    let note: string | null = null;
    try {
      const cursor = JSON.parse(run.cursor_state || '{}') as { phase?: string; note?: string };
      phase = cursor.phase || phase;
      note = cursor.note || null;
    } catch {
      // keep default
    }

    return NextResponse.json({
      run: {
        id: run.id,
        status: run.status, // RUNNING | COMPLETED | PARTIAL | FAILED
        phase,
        note,
        fetched: run.jobs_fetched,
        scored: run.jobs_scored,
        generated: run.jobs_ranked,
        started_at: run.started_at,
        ended_at: run.ended_at,
      },
      recent,
    });
  });
}
