import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

/** AI transparency: aggregates over the AiLog audit trail + score distribution. */
export async function GET() {
  try {
    const [byAction, byModel, totals, jobs] = await Promise.all([
      prisma.aiLog.groupBy({
        by: ['action'],
        _count: { _all: true },
        _avg: { latency_ms: true },
      }),
      prisma.aiLog.groupBy({ by: ['model_version'], _count: { _all: true } }),
      prisma.aiLog.aggregate({ _count: { _all: true }, _avg: { latency_ms: true } }),
      prisma.job.findMany({ where: { score: { not: null } }, select: { score: true } }),
    ]);

    // Score distribution in 10 buckets (0–100%).
    const buckets = Array.from({ length: 10 }, (_, i) => ({
      label: `${i * 10}–${i * 10 + 10}`,
      count: 0,
    }));
    for (const j of jobs) {
      const s = j.score ?? 0;
      const idx = Math.min(9, Math.max(0, Math.floor(s * 10)));
      buckets[idx].count += 1;
    }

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
        scoreDistribution: buckets,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
