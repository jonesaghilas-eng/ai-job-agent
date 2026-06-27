import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';

/** AI transparency: aggregates over the AiLog audit trail + score distribution. */
export async function GET() {
  try {
    const user = await getCurrentUser(); // sets tenant context; aggregates auto-scoped
    const [byAction, byModel, totals, bucketRows] = await Promise.all([
      prisma.aiLog.groupBy({
        by: ['action'],
        _count: { _all: true },
        _avg: { latency_ms: true },
      }),
      prisma.aiLog.groupBy({ by: ['model_version'], _count: { _all: true } }),
      prisma.aiLog.aggregate({ _count: { _all: true }, _avg: { latency_ms: true } }),
      // Bucket scores into deciles in the DB. Raw SQL bypasses the tenant
      // extension, so scope by user_id explicitly.
      prisma.$queryRaw<{ bucket: number; count: number }[]>`
        SELECT LEAST(width_bucket(score, 0, 1, 10), 10) AS bucket, COUNT(*)::int AS count
        FROM "Job" WHERE score IS NOT NULL AND user_id = ${user.id} GROUP BY 1`,
    ]);

    const scoreDistribution = Array.from({ length: 10 }, (_, i) => ({
      label: `${i * 10}–${i * 10 + 10}`,
      count: Number(bucketRows.find((r) => Number(r.bucket) === i + 1)?.count ?? 0),
    }));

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
  } catch (error) {
    console.error('GET /api/insights failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to load insights.' }, { status: 500 });
  }
}
