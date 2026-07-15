import { NextResponse } from 'next/server';
import { advanceAllAutopilotRuns } from '@/lib/autopilot/service';
import { checkWorkerAuth } from '@/lib/worker-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  const workerId = req.headers.get('x-worker-id') || 'autopilot-worker';
  const result = await advanceAllAutopilotRuns(workerId, 3);
  return NextResponse.json({ success: true, ...result });
}
