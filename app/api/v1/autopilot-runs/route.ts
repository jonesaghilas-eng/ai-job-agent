import { NextResponse } from 'next/server';
import { z } from 'zod';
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

export async function GET() {
  return withUser(async (user) => {
    const runs = await prisma.autopilotRun.findMany({ where: { user_id: user.id }, orderBy: { created_at: 'desc' }, take: 50 });
    return NextResponse.json({ success: true, runs }, { headers: { 'Cache-Control': 'no-store' } });
  });
}
