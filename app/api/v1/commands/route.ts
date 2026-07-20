import { NextResponse } from 'next/server';
import { z } from 'zod';
import { POST as runSearchAgent } from '@/app/api/run-agent/route';
import { prisma } from '@/lib/db';
import { AutopilotRunType, createAutopilotRun, enqueueJobsIntoAutopilotRun } from '@/lib/autopilot/service';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const commandSchema = z.discriminatedUnion('command', [
  z.object({ command: z.literal('SEARCH'), payload: z.record(z.string(), z.unknown()).optional() }),
  z.object({
    command: z.literal('APPLY'),
    payload: z.object({
      jobIds: z.array(z.string().min(1).max(160)).min(1).max(100),
    }).optional(),
  }),
]);

export async function POST(req: Request) {
  const parsed = commandSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Ogiltigt kommando', issues: parsed.error.flatten() }, { status: 400 });
  }
  const { command, payload } = parsed.data;

  if (command === 'SEARCH') {
    const delegated = new Request(req.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    });
    return runSearchAgent(delegated);
  }

  return withUser(async (user) => {
    const jobIds = payload?.jobIds ?? [];
    const active = await prisma.autopilotRun.findFirst({
      where: {
        user_id: user.id,
        run_type: AutopilotRunType.APPLICATION,
        status: { in: ['PLANNING', 'RUNNING', 'PAUSED'] },
      },
      orderBy: { created_at: 'desc' },
    });
    const result = active
      ? await enqueueJobsIntoAutopilotRun(active.id, jobIds, { manualPriority: true })
      : {
          queued: jobIds.length,
          run: await createAutopilotRun(user, {
            runType: AutopilotRunType.APPLICATION,
            jobIds,
            durationMinutes: 60,
          }),
        };
    return NextResponse.json({
      success: true,
      durable: true,
      missionType: 'APPLICATION',
      run: result.run,
      summary: { queued: result.queued },
    }, { status: 202 });
  });
}
