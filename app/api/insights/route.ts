import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { logger } from '@/lib/logger';

/** AI transparency: aggregates over the AiLog audit trail + score distribution. */
export async function GET() {
  try {
    return await withUser(async (user) => {
    const [byAction, byModel, totals, scoredJobs] = await Promise.all([
      prisma.aiLog.groupBy({
        by: ['action'],
        _count: { _all: true },
        _avg: { latency_ms: true },
      }),
      prisma.aiLog.groupBy({ by: ['model_version'], _count: { _all: true } }),
      prisma.aiLog.aggregate({ _count: { _all: true }, _avg: { latency_ms: true } }),
      prisma.job.findMany({ where: { user_id: user.id, score: { not: null } }, select: { score: true } }),
    ]);

    const buckets = Array.from({ length: 10 }, () => 0);
    for (const job of scoredJobs) {
      const normalized = Math.max(0, Math.min(1, Number(job.score ?? 0)));
      buckets[Math.min(9, Math.floor(normalized * 10))] += 1;
    }
    const scoreDistribution = buckets.map((count, i) => ({ label: `${i * 10}–${i * 10 + 10}`, count }));

    return NextResponse.json({
      success: true,
      insights: {
        totalCalls: totals._count._all,
        avgLatencyMs: Math.round(totals._avg.latency_ms ?? 0),
        byAction: byAction.map((a) => ({
          action: a.action,
          count: a._count._all,
          avgLatencyMs: Math.round(a._avg.latency_ms ?? 0),
        })),
        byModel: byModel.map((m) => ({ model: m.model_version, count: m._count._all })),
        scoreDistribution,
      },
    });
    });
  } catch (error) {
    logger.error('GET /api/insights failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: 'Failed to load insights.' }, { status: 500 });
  }
}
