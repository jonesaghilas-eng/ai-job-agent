import { NextResponse } from 'next/server';
import { advanceAllAutopilotRuns } from '@/lib/autopilot/service';
import { advanceAutomationSessions } from '@/lib/autopilot/sessions';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  const workerId = req.headers.get('x-worker-id') || 'autopilot-worker';
  return runAsOperator(async () => {
    const result = await advanceAllAutopilotRuns(workerId, 3);
    const sessions = await advanceAutomationSessions(10);
    return NextResponse.json({ success: true, ...result, sessions });
  });
}
