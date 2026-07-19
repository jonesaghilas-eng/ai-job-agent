import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { logger } from '@/lib/logger';

/** Agent run history — surfaces the AgentRun table (previously invisible). */
export async function GET() {
  try {
    return await withUser(async () => {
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
    });
  } catch (error) {
    logger.error('GET /api/runs failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: 'Failed to load runs.' }, { status: 500 });
  }
}
