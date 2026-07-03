import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { sweepGmailConfirmations } from '@/lib/apply/gmail-confirmations';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  let body: { jobKey?: string; limit?: number; dryRun?: boolean } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  return withUser(async (user) => {
    const sweep = await sweepGmailConfirmations({
      userId: user.id,
      jobKey: body.jobKey,
      limit: body.limit,
      dryRun: body.dryRun,
    });
    return NextResponse.json({ success: true, sweep });
  });
}
