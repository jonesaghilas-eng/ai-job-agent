import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The most recent run with its live phase + counts, for the session progress UI. */
export async function GET() {
  await getCurrentUser(); // sets tenant context; the run is auto-scoped per user
  const run = await prisma.agentRun.findFirst({ orderBy: { started_at: 'desc' } });
  if (!run) return NextResponse.json({ run: null });

  let phase = 'FETCH';
  try {
    phase = (JSON.parse(run.cursor_state || '{}') as { phase?: string }).phase || phase;
  } catch {
    // keep default
  }

  return NextResponse.json({
    run: {
      id: run.id,
      status: run.status, // RUNNING | COMPLETED | PARTIAL | FAILED
      phase,
      fetched: run.jobs_fetched,
      scored: run.jobs_scored,
      generated: run.jobs_ranked,
      started_at: run.started_at,
      ended_at: run.ended_at,
    },
  });
}
