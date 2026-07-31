import { NextResponse } from 'next/server';
import { setOperator } from '@/lib/tenant';
import { webhookSecret } from '@/lib/telegram';
import { handleTelegramUpdateDurably } from '@/lib/telegram-update-dedup';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Telegram webhook — the two-way channel. Secured by the secret_token header set
 * on setWebhook. Dispatches to the shared handler used by local long-polling.
 */
export async function POST(req: Request) {
  const expectedSecret = await webhookSecret();
  if (!expectedSecret) return NextResponse.json({ ok: false }, { status: 503 });
  const got = req.headers.get('x-telegram-bot-api-secret-token');
  if (got !== expectedSecret) return NextResponse.json({ ok: true });
  const update = await req.json().catch(() => null);
  logger.info('[Telegram Webhook] Received update:', {
    updateId: update && typeof update === 'object' && 'update_id' in update ? update.update_id : null,
    hasMessage: Boolean(update && typeof update === 'object' && ('message' in update || 'edited_message' in update)),
    hasCallback: Boolean(update && typeof update === 'object' && 'callback_query' in update),
  });
  if (!update) return NextResponse.json({ ok: true });
  setOperator();

  try {
    await handleTelegramUpdateDurably(update);
  } catch (e) {
    logger.error('telegram webhook failed:', { error: e instanceof Error ? e.message : String(e) });
  }
  return NextResponse.json({ ok: true });
}
