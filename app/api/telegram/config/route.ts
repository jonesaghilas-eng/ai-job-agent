import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { getBotToken, setBotToken, getBotUsername } from '@/lib/telegram';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const TOKEN_RE = /^\d{9,10}:[A-Za-z0-9_-]{35}$/;

/** Expose whether the bot token is configured, without revealing it. */
export async function GET() {
  return withUser(async () => {
    const token = await getBotToken();
    const username = token ? await getBotUsername() : null;
    return NextResponse.json({ configured: Boolean(token), username });
  });
}

/** Store a Telegram bot token (operator/admin only — shared for all users). */
export async function POST(req: Request) {
  return withUser(async () => {
    let body: { token?: string };
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ success: false, error: 'Invalid JSON' }, { status: 400 });
    }
    const token = body.token?.trim() ?? '';
    if (!TOKEN_RE.test(token)) {
      return NextResponse.json(
        { success: false, error: 'Ogiltig bot-token. Format: 123456789:ABCdef...' },
        { status: 400 },
      );
    }
    try {
      await setBotToken(token);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Kunde inte spara token.';
      return NextResponse.json({ success: false, error: message }, { status: 500 });
    }
    const username = await getBotUsername();
    return NextResponse.json({ success: true, username });
  });
}
