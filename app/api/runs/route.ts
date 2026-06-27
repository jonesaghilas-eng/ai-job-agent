import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';

/** Agent run history — surfaces the AgentRun table (previously invisible). */
export async function GET() {
  try {
    await getCurrentUser(); // sets tenant context; runs are auto-scoped per user
    const runs = await prisma.agentRun.findMany({
      orderBy: { started_at: 'desc' },
      take: 50,
      select: {
        id: true,
        status: true,
        started_at: true,
        ended_at: true,
        jobs_fetched: true,
        jobs_scored: true,
        jobs_ranked: true,
        instructions: true,
        letter_model: true,
      },
    });
    return NextResponse.json({ success: true, runs });
  } catch (error) {
    console.error('GET /api/runs failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to load runs.' }, { status: 500 });
  }
}
