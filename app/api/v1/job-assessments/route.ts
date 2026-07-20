import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const listQuerySchema = z.object({
  runId: z.string().optional(),
  jobId: z.string().optional(),
  decision: z.enum(['SCORED', 'SHORTLISTED', 'REJECTED', 'INVALIDATED']).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export async function GET(req: NextRequest) {
  const params = Object.fromEntries(req.nextUrl.searchParams.entries());
  const parsed = listQuerySchema.safeParse(params);
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Invalid query', issues: parsed.error.flatten() }, { status: 400 });
  }
  return withUser(async (user) => {
    const { runId, jobId, decision, cursor, limit } = parsed.data;
    const where: Prisma.JobAssessmentWhereInput = { user_id: user.id };
    if (runId) where.autopilot_run_id = runId;
    if (jobId) where.job_id = jobId;
    if (decision) where.decision = decision;
    if (cursor) where.created_at = { lt: new Date(cursor) };

    const assessments = await prisma.jobAssessment.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: limit + 1,
    });

    const hasMore = assessments.length > limit;
    const items = hasMore ? assessments.slice(0, limit) : assessments;
    const nextCursor = hasMore ? items[items.length - 1].created_at.toISOString() : null;

    return NextResponse.json(
      { success: true, assessments: items, nextCursor },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  });
}
