import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { sendTelegram, answerCallbackQuery, webhookSecret } from '@/lib/telegram';
import { answerWaitpoint, latestOpenQuestion } from '@/lib/apply/answer-waitpoint';
import { resolveWaitpoint } from '@/lib/waitpoint';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Find the user linked to a Telegram chat id (they linked it via /start <code>). */
async function userForChat(chatId: string): Promise<{ id: string } | null> {
  const users = await prisma.user.findMany({ select: { id: true, preferences_json: true } });
  return users.find((u) => parsePreferences(u.preferences_json).telegram_chat_id === chatId) ?? null;
}

/**
 * Telegram webhook — the two-way channel. Handles:
 *   • /start <code>  → links this chat to the user who generated <code>.
 *   • plain text     → answers that user's most recent open blocker (2FA code,
 *                      missing info) and requeues the job — so she never leaves Telegram.
 *   • button taps    → skip / pause a blocked job.
 * Secured by the secret_token header set on setWebhook.
 */
export async function POST(req: Request) {
  const expectedSecret = await webhookSecret();
  if (expectedSecret) {
    const got = req.headers.get('x-telegram-bot-api-secret-token');
    if (got !== expectedSecret) return NextResponse.json({ ok: true }); // ignore spoofed
  }
  const update = await req.json().catch(() => null) as {
    message?: { chat?: { id?: number }; text?: string };
    callback_query?: { id: string; data?: string; message?: { chat?: { id?: number } } };
  } | null;
  if (!update) return NextResponse.json({ ok: true });
  setOperator();

  try {
    await runAsOperator(async () => {
      // ---- Button taps (skip / pause) ----
      if (update.callback_query) {
        const cb = update.callback_query;
        const chatId = String(cb.message?.chat?.id ?? '');
        const [action, waitpointId] = String(cb.data ?? '').split(':');
        const user = chatId ? await userForChat(chatId) : null;
        if (user && waitpointId) {
          if (action === 'skip') {
            await resolveWaitpoint({ id: waitpointId, resolution: { confirmed: false, mode: 'telegram_skip' } }).catch(() => {});
            await prisma.job.updateMany({ where: { id: (await prisma.waitpoint.findUnique({ where: { id: waitpointId }, select: { job_key: true } }))?.job_key ?? '', status: { notIn: ['APPLIED', 'REJECTED'] } }, data: { status: 'DISCARDED' } }).catch(() => {});
            await answerCallbackQuery(cb.id, 'Hoppade över det jobbet.');
            if (chatId) await sendTelegram(chatId, '⏭️ Hoppade över jobbet. Fortsätter med nästa.');
          } else {
            await answerCallbackQuery(cb.id);
          }
        } else {
          await answerCallbackQuery(cb.id);
        }
        return;
      }

      // ---- Messages ----
      const msg = update.message;
      const chatId = String(msg?.chat?.id ?? '');
      const text = String(msg?.text ?? '').trim();
      if (!chatId || !text) return;

      // Link handshake: /start <code>
      const startMatch = text.match(/^\/start\s+(\S+)/);
      if (startMatch) {
        const code = startMatch[1];
        const users = await prisma.user.findMany({ select: { id: true, preferences_json: true } });
        const target = users.find((u) => parsePreferences(u.preferences_json).telegram_link_code === code);
        if (target) {
          const prefs = parsePreferences(target.preferences_json);
          await prisma.user.update({ where: { id: target.id }, data: { preferences_json: JSON.stringify(sanitizePreferences({ telegram_chat_id: chatId, telegram_link_code: '' }, prefs)) } });
          await sendTelegram(chatId, '✅ *Nexus är kopplat.* Härifrån kan du svara på frågor och godkänna direkt i chatten. Jag pingar dig bara när något behöver dig.');
        } else {
          await sendTelegram(chatId, 'Kopplingskoden hittades inte eller har gått ut. Starta om från Profil → Telegram i appen.');
        }
        return;
      }
      if (text === '/start') {
        await sendTelegram(chatId, 'Hej! Koppla ditt konto från *Profil → Telegram* i Nexus-appen, så kan jag skicka notiser och ta emot dina svar här.');
        return;
      }

      // Plain text = an answer to the latest open blocker.
      const user = await userForChat(chatId);
      if (!user) {
        await sendTelegram(chatId, 'Den här chatten är inte kopplad. Öppna Profil → Telegram i appen och tryck Koppla.');
        return;
      }
      const wp = await latestOpenQuestion(user.id);
      if (!wp) {
        await sendTelegram(chatId, 'Inget väntar på svar just nu. 👍');
        return;
      }
      const prompt = wp.prompt && typeof wp.prompt === 'object' ? wp.prompt as { missing?: { label?: string }[] } : {};
      const label = prompt.missing?.[0]?.label || 'Svar';
      const res = await answerWaitpoint(user.id, wp.id, [{ label, value: text }]);
      if (res.ok) await sendTelegram(chatId, `✅ Sparat och jobbet är återköat — kör om med ditt svar. Fortsätter med resten.`);
      else await sendTelegram(chatId, `Kunde inte spara svaret: ${res.error ?? 'okänt fel'}.`);
    });
  } catch (e) {
    console.error('telegram webhook failed:', e instanceof Error ? e.message : e);
  }
  return NextResponse.json({ ok: true });
}
