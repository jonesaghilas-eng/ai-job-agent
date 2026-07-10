import { prisma } from './db';
import { runAsOperator } from './tenant';
import { parsePreferences, sanitizePreferences } from './preferences';
import { sendTelegram, answerCallbackQuery, sendChatAction } from './telegram';
import { resolveWaitpoint } from './waitpoint';
import { runTelegramAgent } from './telegram-agent';
import { transcribeVoice } from './transcribe';

export interface TelegramUpdate {
  update_id: number;
  message?: {
    chat?: { id?: number };
    text?: string;
    voice?: { file_id: string };
    date?: number;
  };
  callback_query?: {
    id: string;
    data?: string;
    message?: { chat?: { id?: number } };
  };
}

async function userForChat(chatId: string): Promise<{ id: string } | null> {
  const users = await prisma.user.findMany({ select: { id: true, preferences_json: true } });
  return users.find((u) => parsePreferences(u.preferences_json).telegram_chat_id === chatId) ?? null;
}

export async function handleTelegramUpdate(update: TelegramUpdate): Promise<void> {
  await runAsOperator(async () => {
    if (update.callback_query) {
      const cb = update.callback_query;
      const chatId = String(cb.message?.chat?.id ?? '');
      const [action, waitpointId] = String(cb.data ?? '').split(':');
      const user = chatId ? await userForChat(chatId) : null;
      if (user && waitpointId) {
        if (action === 'skip') {
          await resolveWaitpoint({ id: waitpointId, resolution: { confirmed: false, mode: 'telegram_skip' } }).catch(() => {});
          await prisma.job.updateMany({
            where: { id: (await prisma.waitpoint.findUnique({ where: { id: waitpointId }, select: { job_key: true } }))?.job_key ?? '', status: { notIn: ['APPLIED', 'REJECTED'] } },
            data: { status: 'DISCARDED' },
          }).catch(() => {});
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

    const msg = update.message;
    const chatId = String(msg?.chat?.id ?? '');
    const text = String(msg?.text ?? '').trim();
    const voiceFileId = msg?.voice?.file_id;
    if (!chatId) return;

    if (voiceFileId) {
      const chatUser = await userForChat(chatId);
      if (!chatUser) {
        await sendTelegram(chatId, 'Den här chatten är inte kopplad. Öppna Profil → Telegram i appen och tryck Koppla.');
        return;
      }
      await sendChatAction(chatId, 'record_voice');
      const result = await transcribeVoice(voiceFileId);
      if (!result) {
        await sendTelegram(chatId, 'Kunde inte transkribera röstmeddelandet. Lägg till en OpenAI- eller Google-nyckel i Inställningar, eller skriv text istället.');
        return;
      }
      await sendTelegram(chatId, `*Hörde:* ${result.text}`);
      const full = await prisma.user.findUnique({ where: { id: chatUser.id } });
      if (!full) return;
      await sendChatAction(chatId, 'typing');
      const reply = await runTelegramAgent(full, result.text);
      await sendTelegram(chatId, reply);
      return;
    }

    if (!text) return;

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

    const chatUser = await userForChat(chatId);
    if (!chatUser) {
      await sendTelegram(chatId, 'Den här chatten är inte kopplad. Öppna Profil → Telegram i appen och tryck Koppla.');
      return;
    }
    const full = await prisma.user.findUnique({ where: { id: chatUser.id } });
    if (!full) return;
    await sendChatAction(chatId, 'typing');
    const reply = await runTelegramAgent(full, text);
    await sendTelegram(chatId, reply);
  });
}
