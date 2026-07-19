import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { telegramConfigured, getBotUsername, findChatIdForLinkCode, sendTelegram } from '@/lib/telegram';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Current Telegram link status. */
export async function GET() {
  return withUser(async (user) => {
    const prefs = parsePreferences(user.preferences_json);
    return NextResponse.json({ configured: await telegramConfigured(), connected: Boolean(prefs.telegram_chat_id) });
  });
}

/**
 * Link handshake (no hosted webhook needed):
 *   action=start  → generate a code + return the t.me deep link to tap.
 *   action=verify → read the bot's updates for that code, save the chat id, ping.
 *   action=disconnect / test → self-explanatory.
 */
export async function POST(req: Request) {
  if (!(await telegramConfigured())) {
    logger.error('[Telegram API] TELEGRAM_BOT_TOKEN is missing or not configured');
    return NextResponse.json({ success: false, error: 'Telegram är inte konfigurerat (operatör måste sätta TELEGRAM_BOT_TOKEN).' }, { status: 400 });
  }
  const body = await req.json().catch(() => ({})) as { action?: string };
  return withUser(async (user) => {
    const prefs = parsePreferences(user.preferences_json);
    const save = (patch: Record<string, unknown>) =>
      prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(sanitizePreferences(patch, prefs)) } });

    if (body.action === 'start') {
      const code = `nx${Math.random().toString(36).slice(2, 8)}`;
      await save({ telegram_link_code: code });
      const username = await getBotUsername();
      return NextResponse.json({
        success: true,
        code,
        username,
        deepLink: username ? `https://t.me/${username}?start=${code}` : null,
      });
    }

    if (body.action === 'verify') {
      // Webhook usually links automatically when she taps Start. This is a manual
      // fallback that reads pending updates in case the webhook wasn't set.
      if (prefs.telegram_chat_id) return NextResponse.json({ success: true, connected: true });
      if (!prefs.telegram_link_code) return NextResponse.json({ success: false, error: 'Starta anslutningen först.' });
      const chatId = await findChatIdForLinkCode(prefs.telegram_link_code);
      if (!chatId) return NextResponse.json({ success: false, error: 'Väntar på att du trycker Start i Telegram…' });
      await save({ telegram_chat_id: chatId, telegram_link_code: '' });
      await sendTelegram(chatId, '✅ *Nexus är kopplat.* Jag pingar dig när något behöver dig och skickar en daglig sammanfattning.');
      return NextResponse.json({ success: true, connected: true });
    }

    if (body.action === 'test') {
      if (!prefs.telegram_chat_id) {
        logger.info('[Telegram API] Test failed: no chat id linked');
        return NextResponse.json({ success: false, error: 'Inte kopplat än.' });
      }
      const ok = await sendTelegram(prefs.telegram_chat_id, '🔔 Testnotis från Nexus — allt fungerar.');
      logger.info(`[Telegram API] Test message to ${prefs.telegram_chat_id} success:`, { ok });
      return NextResponse.json({ success: ok });
    }

    if (body.action === 'disconnect') {
      await save({ telegram_chat_id: '', telegram_link_code: '' });
      return NextResponse.json({ success: true, connected: false });
    }

    return NextResponse.json({ success: false, error: 'Unknown action' }, { status: 400 });
  });
}
