import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { sendTelegram, telegramConfigured } from '@/lib/telegram';
import { getActiveTelegramChatId } from '@/lib/telegram-pairing';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Daily digest to each Telegram-linked user: what the agent did today, what's
 * still queued, and what needs her. Deduped by preferences.telegram_last_digest so
 * the worker can call this every loop cheaply — it only sends once per calendar day.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  if (!(await telegramConfigured())) return NextResponse.json({ success: true, sent: 0, reason: 'telegram_not_configured' });
  setOperator();

  const today = new Date().toISOString().slice(0, 10);
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  let sent = 0;

  await runAsOperator(async () => {
    const users = await prisma.user.findMany({ select: { id: true, preferences_json: true } });
    for (const user of users) {
      const prefs = parsePreferences(user.preferences_json);
      if (prefs.telegram_last_digest === today) continue;
      const chatId = await getActiveTelegramChatId(user.id);
      if (!chatId) continue;

      const [appliedToday, unverified, blocked, queued] = await Promise.all([
        prisma.job.count({ where: { user_id: user.id, status: 'APPLIED', updated_at: { gte: dayStart } } }),
        prisma.applyTask.count({ where: { user_id: user.id, status: 'SUBMIT_UNVERIFIED' } }),
        prisma.waitpoint.count({ where: { user_id: user.id, status: 'OPEN', kind: { not: 'CONFIRM_SUBMIT' } } }),
        prisma.applyTask.count({ where: { user_id: user.id, status: { in: ['QUEUED', 'RETRY_SCHEDULED', 'BROWSER_RUNNING'] } } }),
      ]);

      // Nothing happened and nothing needs her → stay quiet (don't nag daily).
      if (appliedToday === 0 && blocked === 0 && queued === 0) {
        await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(sanitizePreferences({ telegram_last_digest: today }, prefs)) } });
        continue;
      }

      const base = process.env.APP_URL?.replace(/\/$/, '') ?? '';
      const lines = [
        `📊 *Nexus — dagens sammanfattning*`,
        `✅ Skickade idag: *${appliedToday}*`,
        queued > 0 ? `⏳ I kö/pågår: ${queued}` : '',
        unverified > 0 ? `⚠️ Osäkra (kollar kvitton): ${unverified}` : '',
        blocked > 0 ? `🔔 *Behöver dig: ${blocked}*${base ? ` → [öppna](${base}/applications)` : ''}` : '',
        blocked === 0 ? `Inget som behöver dig just nu. 👍` : '',
      ].filter(Boolean);
      if (await sendTelegram(chatId, lines.join('\n'))) sent++;
      await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(sanitizePreferences({ telegram_last_digest: today }, prefs)) } });
    }
  });

  return NextResponse.json({ success: true, sent });
}
