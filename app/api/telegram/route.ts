import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Retired legacy endpoint. Telegram chat ids used to be stored in the mutable
 * preferences blob, which could bypass the profile-bound TelegramBinding
 * protocol. All callers must use /api/v1/integrations/telegram.
 */
export async function GET() {
  return NextResponse.json({ success: false, error: 'ENDPOINT_RETIRED', replacement: '/api/v1/integrations/telegram' }, { status: 410 });
}

/**
 * Link handshake (no hosted webhook needed):
 *   action=start  → generate a code + return the t.me deep link to tap.
 *   action=verify → read the bot's updates for that code, save the chat id, ping.
 *   action=disconnect / test → self-explanatory.
 */
export async function POST(req: Request) {
  void req;
  return NextResponse.json({ success: false, error: 'ENDPOINT_RETIRED', replacement: '/api/v1/integrations/telegram' }, { status: 410 });
}
