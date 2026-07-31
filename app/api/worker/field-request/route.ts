import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { withJobOwner } from '@/lib/worker-scope';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { getApplyProfile } from '@/lib/profile';
import { recordEvent, JobEventType } from '@/lib/events';
import { sendTelegram } from '@/lib/telegram';
import { getActiveTelegramChatId } from '@/lib/telegram-pairing';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The worker hit a REQUIRED field it couldn't answer from the user's Application Info.
 * Record it as a request so it shows up in the Profile tab for the user to fill —
 * that's what makes the profile "grow" from real form encounters. Deduped against
 * fields already answered or already requested.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;

  let body: { jobKey?: string; fields?: { key?: string; label?: string }[] };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.jobKey || !Array.isArray(body.fields) || body.fields.length === 0) {
    return NextResponse.json({ success: false, error: 'Missing jobKey or fields' }, { status: 400 });
  }

  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);

  try {
    await withJobOwner(body.jobKey, async (userId) => {
      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) return;
      const job = await prisma.job.findUnique({ where: { id: body.jobKey }, select: { title: true, company: true } }).catch(() => null);
      const prefs = parsePreferences(user.preferences_json);
      const applyProfile = await getApplyProfile(user);
      const have = new Set([...Object.keys(applyProfile), ...prefs.apply_requests.map((r) => r.key)]);
      const jobLine = job?.title ? `${job.title}${job.company ? ` · ${job.company}` : ''}` : '';
      const additions = (body.fields ?? [])
        .map((f) => ({
          key: (f.key && slug(f.key)) || slug(f.label ?? ''),
          label: (f.label ?? f.key ?? '').trim(),
          context: jobLine || undefined,
          asked_at: new Date().toISOString(),
        }))
        .filter((f) => f.key && f.label && !have.has(f.key));
      if (additions.length === 0) return;
      // Dedup within this batch too.
      const seen = new Set<string>();
      const merged = [...prefs.apply_requests];
      for (const a of additions) {
        if (seen.has(a.key)) continue;
        seen.add(a.key);
        merged.push(a);
      }
      const next = sanitizePreferences({ apply_requests: merged.slice(0, 50) }, prefs);
      await prisma.user.update({ where: { id: userId }, data: { preferences_json: JSON.stringify(next) } });
      // Ask her on Telegram right away — she can just reply with the answer and the
      // AI agent saves it + the job continues. No need to open the app.
      const chatId = await getActiveTelegramChatId(userId);
      if (chatId) {
        const question = additions.length === 1
          ? `Jag behöver ett svar på följande fråga för att fortsätta ansökan:`
          : `Jag behöver svar på följande ${additions.length} frågor för att fortsätta ansökan:`;
        await sendTelegram(
          chatId,
          [
            `*Hej!* ${question}`,
            jobLine ? `Ansökan: _${jobLine}_` : '',
            '',
            ...additions.map((a, i) => `${i + 1}. *${a.label}*${a.context ? ` _(${a.context})_` : ''}`),
            '',
            additions.length === 1
              ? `Svara direkt här, till exempel: "${additions[0].label}: ditt svar" eller bara svaret. Jag sparar det och fortsätter.`
              : `Svara hur du vill — en i taget eller alla på en gång, t.ex. "1. ja, 2. Stockholm". Jag sparar svaren och fyller i formuläret åt dig.`,
          ].filter(Boolean).join('\n'),
        ).catch(() => {});
      }
      await recordEvent({
        jobKey: body.jobKey!,
        type: JobEventType.WORKER_STEP,
        payload: {
          step: 'Behöver mer profilinfo',
          detail: additions.map((a) => a.label).join(' · '),
          data: { fields: additions, source: jobLine },
        },
        source: 'worker',
      });
    });
  } catch (e) {
    logger.error('worker/field-request failed:', { error: e instanceof Error ? e.message : String(e) });
  }
  return NextResponse.json({ success: true });
}
