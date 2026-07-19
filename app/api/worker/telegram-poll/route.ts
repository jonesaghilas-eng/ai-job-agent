import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { getBotToken } from '@/lib/telegram';
import { handleTelegramUpdateDurably } from '@/lib/telegram-update-dedup';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Long-polling endpoint used by the local desktop poller. Fetches updates from
 * Telegram directly and dispatches them through the same handler as the webhook.
 * The worker only calls this when running in local desktop mode without a public
 * webhook URL.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const token = await getBotToken();
  if (!token) return NextResponse.json({ ok: true, processed: 0 });

  const body = await req.json().catch(() => ({})) as { offset?: number; limit?: number };
  const offset = Number(body.offset ?? 0) || 0;
  const limit = Math.max(1, Math.min(100, Number(body.limit ?? 10) || 10));

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?offset=${offset}&limit=${limit}&timeout=10`, {
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json().catch(() => ({ ok: false, result: [] })) as { ok: boolean; description?: string; result: { update_id: number }[] };
    if (!data.ok || !Array.isArray(data.result)) {
      logger.error('[telegram-poll] Telegram rejected getUpdates:', { status: res.status, description: data.description ?? 'invalid response' });
      return NextResponse.json({ ok: false, processed: 0, error: data.description ?? `Telegram HTTP ${res.status}` }, { status: 502 });
    }

    let lastUpdateId = offset;
    for (const update of data.result) {
      try {
        await handleTelegramUpdateDurably(update);
        lastUpdateId = Math.max(lastUpdateId, update.update_id);
      } catch (e) {
        logger.error('[telegram-poll] update handler failed:', { error: e instanceof Error ? e.message : String(e) });
      }
    }

    return NextResponse.json({ ok: true, processed: data.result.length, lastUpdateId });
  } catch (e) {
    const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : '';
    const message = [e instanceof Error ? e.message : String(e), cause].filter(Boolean).join(': ');
    logger.error('[telegram-poll] Telegram fetch failed:', { error: message });
    return NextResponse.json({ ok: false, processed: 0, error: message }, { status: 502 });
  }
}
