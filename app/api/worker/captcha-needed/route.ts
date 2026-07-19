import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { parsePreferences } from '@/lib/preferences';
import { sendTelegram } from '@/lib/telegram';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * A job hit a CAPTCHA/bot challenge mid-flow. The worker has already parked it as
 * a SOLVE_CAPTCHA waitpoint. Notify the user via Telegram once so they can open
 * the live browser, solve the challenge and press Done.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const body = await req.json().catch(() => ({})) as { jobKey?: string; liveViewUrl?: string; reason?: string };
  if (!body.jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });

  try {
    await withJobOwner(body.jobKey, async (userId) => {
      const [user, job] = await Promise.all([
        prisma.user.findUnique({ where: { id: userId }, select: { preferences_json: true } }),
        prisma.job.findUnique({ where: { id: body.jobKey }, select: { company: true, title: true } }),
      ]);
      if (!user) return;
      const prefs = parsePreferences(user.preferences_json);
      if (!prefs.telegram_chat_id) return;

      const company = (job?.company ?? 'portalen').trim();
      const title = (job?.title ?? 'Jobb').trim();
      const lines = [
        `🤖 *${company}* kräver en mänsklig verifiering`,
        `"${title}" fastnade på en CAPTCHA/robot-kontroll som jag inte kan lösa själv.`,
      ];
      if (body.liveViewUrl) {
        lines.push(`Öppna live browser och lös steget: ${body.liveViewUrl}`);
      } else {
        lines.push('Lös steget i din vanliga browser på portalen — workern fortsätter automatiskt när waitpointen är klar.');
      }
      lines.push('När du är klar, skriv "klar" här eller tryck Done i appen.');
      await sendTelegram(prefs.telegram_chat_id, lines.join('\n')).catch(() => {});
    });
  } catch (e) {
    logger.error('worker/captcha-needed failed:', { error: e instanceof Error ? e.message : String(e) });
  }
  return NextResponse.json({ success: true });
}
