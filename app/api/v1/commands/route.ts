import { NextResponse } from 'next/server';
import { POST as runSearchAgent } from '@/app/api/run-agent/route';
import { prisma } from '@/lib/db';
import { createAutopilotRun, enqueueJobsIntoAutopilotRun } from '@/lib/autopilot/service';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type CommandBody = {
  command?: 'SEARCH' | 'APPLY';
  payload?: Record<string, unknown>;
};

export async function POST(req: Request) {
  let body: CommandBody;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  if (body.command === 'SEARCH') {
    const delegated = new Request(req.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body.payload ?? {}),
    });
    return runSearchAgent(delegated);
  }

  if (body.command === 'APPLY') {
    const payload = body.payload ?? {};
    return withUser(async (user) => {
      const jobIds = Array.isArray(payload.jobIds)
        ? payload.jobIds.filter((id): id is string => typeof id === 'string')
        : [];
      if (jobIds.length === 0) {
        return NextResponse.json({ success: false, error: 'Välj minst ett jobb' }, { status: 400 });
      }
      const active = await prisma.autopilotRun.findFirst({
        where: { status: { in: ['PLANNING', 'RUNNING', 'PAUSED'] } },
        orderBy: { created_at: 'desc' },
      });
      const result = active
        ? await enqueueJobsIntoAutopilotRun(active.id, jobIds, { manualPriority: true })
        : { queued: jobIds.length, run: await createAutopilotRun(user, { jobIds, durationMinutes: 60 }) };
      return NextResponse.json({
        success: true,
        durable: true,
        missionType: 'AUTOPILOT',
        run: result.run,
        summary: { queued: result.queued },
      }, { status: 202 });
    });
  }

  return NextResponse.json({ success: false, error: 'Unsupported command' }, { status: 400 });
}
