import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { setBotToken } from '@/lib/telegram';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Operator-only: store the Telegram bot token in the DB (encrypted) so the app can
 * use it without a redeploy/env change. Worker-secret protected. Rotate anytime by
 * posting a new token (the old row is replaced).
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const body = await req.json().catch(() => ({})) as { token?: string };
  const token = (body.token ?? '').trim();
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
    return NextResponse.json({ success: false, error: 'Invalid token format' }, { status: 400 });
  }
  try {
    await setBotToken(token);
    return NextResponse.json({ success: true });
  } catch (e) {
    return NextResponse.json({ success: false, error: e instanceof Error ? e.message : 'failed' }, { status: 500 });
  }
}
