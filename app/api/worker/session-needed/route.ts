import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { sendTelegram } from '@/lib/telegram';
import { getActiveTelegramChatId } from '@/lib/telegram-pairing';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * A job hit a login/CAPTCHA wall on a portal where the user has no session. Mark
 * that portal (by company) as "needs session" so the worker stops grinding its
 * sibling jobs, and ask the user ONCE (Telegram) to connect the session — after
 * which all jobs on that portal flow. Legitimate: one human login, session reuse.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  const body = await req.json().catch(() => ({})) as { jobKey?: string };
  if (!body.jobKey) return NextResponse.json({ success: false, error: 'Missing jobKey' }, { status: 400 });

  try {
    await withJobOwner(body.jobKey, async (userId) => {
      const [user, job] = await Promise.all([
        prisma.user.findUnique({ where: { id: userId }, select: { preferences_json: true } }),
        prisma.job.findUnique({ where: { id: body.jobKey }, select: { company: true } }),
      ]);
      if (!user) return;
      const company = (job?.company ?? '').trim();
      if (!company) return;
      const prefs = parsePreferences(user.preferences_json);
      const already = prefs.apply_session_needed.some((c) => c.toLowerCase() === company.toLowerCase());
      if (!already) {
        const next = sanitizePreferences({ apply_session_needed: [...prefs.apply_session_needed, company].slice(0, 100) }, prefs);
        await prisma.user.update({ where: { id: userId }, data: { preferences_json: JSON.stringify(next) } });
        // Ask once per company. Count how many of her jobs are on this portal.
        const siblingCount = await prisma.job.count({ where: { user_id: userId, company, status: { in: ['APPROVED', 'SCORED', 'FAILED', 'SUBMIT_UNVERIFIED'] } } });
        const chatId = await getActiveTelegramChatId(userId);
        if (chatId) {
          await sendTelegram(chatId, [
            `🔐 *${company} kräver din inloggning*`,
            `${siblingCount} jobb hos ${company} går via en portal med login/CAPTCHA som jag inte kan passera åt dig.`,
            `Logga in där en gång i din Chrome och koppla sessionen (tillägget) — så skickar jag alla ${siblingCount} automatiskt. Tills dess hoppar jag över dem och fortsätter med andra jobb.`,
          ].join('\n')).catch(() => {});
        }
      }
    });
  } catch (e) {
    logger.error('worker/session-needed failed:', { error: e instanceof Error ? e.message : String(e) });
  }
  return NextResponse.json({ success: true });
}
