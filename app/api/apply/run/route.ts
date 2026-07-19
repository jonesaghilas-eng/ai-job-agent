import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { createApplyRun } from '@/lib/apply/run';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function POST(req: Request) {
  let body: { jobIds?: string[]; maxJobs?: number; mode?: string; speedProfile?: string } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  try {
    return await withUser(async (user) => {
      const jobIds = Array.isArray(body.jobIds) ? body.jobIds.filter((id) => typeof id === 'string') : undefined;
      const result = await createApplyRun({
        user,
        jobIds,
        maxJobs: body.maxJobs,
        mode: body.mode,
        speedProfile: body.speedProfile,
      });
      return NextResponse.json({ success: true, ...result });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not start autopilot run';
    logger.error('apply/run failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}

