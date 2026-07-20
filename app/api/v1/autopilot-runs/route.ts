import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { AutopilotRunType, createAutopilotRun } from '@/lib/autopilot/service';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const createSchema = z.object({
  runType: z.enum([AutopilotRunType.DISCOVERY, AutopilotRunType.APPLICATION]).default(AutopilotRunType.DISCOVERY),
  goal: z.string().trim().max(500).optional(),
  instructions: z.string().trim().max(4_000).optional(),
  durationMinutes: z.number().int().min(1).max(480).optional(),
  deadlineAt: z.string().datetime().optional(),
  dailyVerifiedLimit: z.number().int().min(0).max(3).optional(),
  budgetUsd: z.number().min(0).max(0.01).optional(),
  visionBudgetUsd: z.number().min(0).max(0.005).optional(),
  jobIds: z.array(z.string().uuid()).max(100).optional(),
  selectionPolicy: z.object({
    minScore: z.number().min(0).max(1).optional(),
    minQuality: z.number().min(0).max(1).optional(),
    minConfidence: z.number().min(0).max(1).optional(),
    maxLegitimacyRisk: z.enum(['low', 'medium']).optional(),
  }).optional(),
});

export async function POST(req: Request) {
  const parsed = createSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Ogiltiga uppdragsinställningar', issues: parsed.error.flatten() }, { status: 400 });
  }
  return withUser(async (user) => {
    if (parsed.data.runType === AutopilotRunType.APPLICATION && !(parsed.data.jobIds?.length)) {
      return NextResponse.json({ success: false, error: 'Välj minst ett jobb för en ansökningskörning' }, { status: 400 });
    }
    const active = await prisma.autopilotRun.findFirst({
      where: {
        user_id: user.id,
        run_type: parsed.data.runType,
        status: { in: ['PLANNING', 'RUNNING', 'PAUSED'] },
      },
      orderBy: { created_at: 'desc' },
    });
    if (active) {
      return NextResponse.json({ success: false, error: `En aktiv ${parsed.data.runType === AutopilotRunType.DISCOVERY ? 'jobbsökning' : 'ansökningskörning'} finns redan`, runId: active.id }, { status: 409 });
    }
    const run = await createAutopilotRun(user, {
      ...parsed.data,
      deadlineAt: parsed.data.deadlineAt ? new Date(parsed.data.deadlineAt) : undefined,
    });
    return NextResponse.json({ success: true, run }, { status: 201 });
  });
}

const listQuerySchema = z.object({
  runType: z.enum([AutopilotRunType.DISCOVERY, AutopilotRunType.APPLICATION, AutopilotRunType.LEGACY]).optional(),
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
    const { runType, cursor, limit } = parsed.data;
    const where: Prisma.AutopilotRunWhereInput = { user_id: user.id };
    if (runType) where.run_type = runType;
    if (cursor) where.created_at = { lt: new Date(cursor) };

    const runs = await prisma.autopilotRun.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: limit + 1,
    });

    const hasMore = runs.length > limit;
    const items = hasMore ? runs.slice(0, limit) : runs;
    const nextCursor = hasMore ? items[items.length - 1].created_at.toISOString() : null;

    return NextResponse.json(
      { success: true, runs: items, nextCursor },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  });
}
