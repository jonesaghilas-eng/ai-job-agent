import { NextResponse } from 'next/server';
import { recordOutcome, type OutcomeSignal } from '@/lib/outcome';
import { getCurrentUser } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Manually mark an outcome (interview | rejection) for a job. */
export async function POST(req: Request) {
  await getCurrentUser(); // sets tenant context; outcome writes auto-scoped per user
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
    const result = await recordOutcome({
      jobKey: body.jobKey,
      outcome: body.outcome as OutcomeSignal,
      source: 'human',
      detail: body.detail,
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    console.error('Record outcome failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to record outcome' }, { status: 500 });
  }
}
