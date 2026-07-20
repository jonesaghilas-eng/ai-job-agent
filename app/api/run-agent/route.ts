import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { AutopilotRunType, createAutopilotRun, getAutopilotRun } from '@/lib/autopilot/service';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const legacySchema = z.object({
  instructions: z.string().trim().max(4_000).optional(),
  queries: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  timeBudgetMs: z.number().int().positive().max(8 * 60 * 60_000).optional(),
  durationMinutes: z.number().int().min(1).max(480).optional(),
  runId: z.string().uuid().optional(),
}).passthrough();

function legacyResponse(run: NonNullable<Awaited<ReturnType<typeof getAutopilotRun>>>, reused: boolean) {
  const fetched = run.searchRuns.reduce((sum, item) => sum + item.jobs_fetched, 0);
  const scored = run.searchRuns.reduce((sum, item) => sum + item.jobs_scored, 0);
  const generated = run.searchRuns.reduce((sum, item) => sum + item.jobs_ranked, 0);
  return {
    success: true,
    durable: true,
    reused,
    run_id: run.id,
    status: run.status,
    stats: { fetched, scored, generated, found: fetched, filtered: 0, filteredReasons: {} },
    run,
  };
}

/**
 * Temporary compatibility adapter. Search/scoring/drafting now belongs to the
 * durable Autopilot runner and never executes inside this HTTP request.
 */
export async function POST(req: Request) {
  const parsed = legacySchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Ogiltiga uppdragsinställningar' }, { status: 400 });
  }

  return withUser(async (user) => {
    if (parsed.data.runId) {
      const requested = await getAutopilotRun(parsed.data.runId, user.id);
      if (requested) return NextResponse.json(legacyResponse(requested, true), { status: 202 });
    }

    const active = await prisma.autopilotRun.findFirst({
      where: {
        user_id: user.id,
        run_type: AutopilotRunType.DISCOVERY,
        status: { in: ['PLANNING', 'RUNNING', 'PAUSED'] },
      },
      orderBy: { created_at: 'desc' },
    });
    if (active) {
      const run = await getAutopilotRun(active.id, user.id);
      if (run) return NextResponse.json(legacyResponse(run, true), { status: 202 });
    }

    const queryInstruction = parsed.data.queries?.length
      ? `Prioritera följande sökspår: ${parsed.data.queries.join(', ')}.`
      : '';
    const instructions = [parsed.data.instructions, queryInstruction].filter(Boolean).join('\n\n') || undefined;
    const durationMinutes = parsed.data.durationMinutes
      ?? Math.max(1, Math.ceil((parsed.data.timeBudgetMs ?? 60 * 60_000) / 60_000));
    const run = await createAutopilotRun(user, {
      runType: AutopilotRunType.DISCOVERY,
      instructions,
      durationMinutes,
    });
    if (!run) return NextResponse.json({ success: false, error: 'Kunde inte skapa uppdraget' }, { status: 500 });
    return NextResponse.json(legacyResponse(run, false), { status: 202 });
  });
}
