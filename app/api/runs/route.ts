import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

/** Agent run history — surfaces the AgentRun table (previously invisible). */
export async function GET() {
  try {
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
      },
    });
    return NextResponse.json({ success: true, runs });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
