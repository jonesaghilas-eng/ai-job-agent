import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { sweepGmailConfirmations } from '@/lib/apply/gmail-confirmations';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { userId?: string; jobKey?: string; limit?: number; dryRun?: boolean } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  try {
    const sweep = await sweepGmailConfirmations({
      userId: body.userId,
      jobKey: body.jobKey,
      limit: body.limit,
      dryRun: body.dryRun,
    });
    return NextResponse.json({ success: true, sweep });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Gmail confirmation sweep failed';
    logger.error('worker/gmail-confirmations failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
