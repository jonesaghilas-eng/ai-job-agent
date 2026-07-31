import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { getBotToken, getBotUsername } from '@/lib/telegram';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Expose whether the bot token is configured, without revealing it. */
export async function GET() {
  return withUser(async () => {
    const token = await getBotToken();
    const username = token ? await getBotUsername() : null;
    return NextResponse.json({ configured: Boolean(token), username });
  });
}

/**
 * Candidate profiles must never replace the installation-wide bot token.
 * Provisioning is available only through the worker-secret protected operator
 * endpoint /api/worker/set-telegram-token.
 */
export async function POST(req: Request) {
  void req;
  return NextResponse.json({ success: false, error: 'OPERATOR_ENDPOINT_REQUIRED' }, { status: 403 });
}
