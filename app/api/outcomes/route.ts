import { NextResponse } from 'next/server';
import { recordOutcome, type OutcomeSignal } from '@/lib/outcome';
import { withUser } from '@/lib/with-tenant';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Manually mark an outcome (interview | rejection) for a job. */
export async function POST(req: Request) {
  let body: { jobKey?: string; outcome?: string; detail?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body.jobKey || (body.outcome !== 'interview' && body.outcome !== 'rejection')) {
    return NextResponse.json(
      { success: false, error: 'Require jobKey and outcome ("interview" | "rejection")' },
      { status: 400 },
    );
  }

  try {
    return await withUser(async () => {
      const result = await recordOutcome({
        jobKey: body.jobKey!,
        outcome: body.outcome as OutcomeSignal,
        source: 'human',
        detail: body.detail,
      });
      return NextResponse.json({ success: true, ...result });
    });
  } catch (error) {
    logger.error('Record outcome failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: 'Failed to record outcome' }, { status: 500 });
  }
}
