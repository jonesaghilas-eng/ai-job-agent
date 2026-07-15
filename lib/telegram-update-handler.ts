import { prisma } from './db';
import { runAsOperator, runWithTenant } from './tenant';
import { parsePreferences, sanitizePreferences } from './preferences';
import { sendTelegram, answerCallbackQuery, sendChatAction } from './telegram';
import { resolveWaitpoint } from './waitpoint';
import { runTelegramAgent } from './telegram-agent';
import { handleTelegramAnswer } from './apply/telegram-answer';
import { transcribeVoice } from './transcribe';
import { appendTelegramContext } from './telegram-context';
import { mutatePreferences } from './preferences-store';

// Loop-prevention guards: rate limit, dedup identical messages, and detect repeated bot replies.
const lastUserMessageAt = new Map<string, number>();
const recentMessageHashes = new Map<string, number>();
const lastBotReplyByChat = new Map<string, string>();
const lastReplyCount = new Map<string, number>();
const RATE_LIMIT_MS = 2000;
const DEDUP_WINDOW_MS = 60_000;
const REPEATED_REPLY_THRESHOLD = 3;

function userKey(chatId: string, text: string): string {
  return `${chatId}::${text.toLowerCase().trim()}`;
}

function isRateLimited(chatId: string): boolean {
  const now = Date.now();
  const last = lastUserMessageAt.get(chatId) ?? 0;
  if (now - last < RATE_LIMIT_MS) return true;
  lastUserMessageAt.set(chatId, now);
  return false;
}

function isDuplicate(chatId: string, text: string): boolean {
  const key = userKey(chatId, text);
  const now = Date.now();
  const firstSeen = recentMessageHashes.get(key) ?? 0;
  recentMessageHashes.set(key, now);
  if (Math.random() < 0.05) {
    for (const [k, t] of recentMessageHashes) if (now - t > DEDUP_WINDOW_MS) recentMessageHashes.delete(k);
  }
  return now - firstSeen < DEDUP_WINDOW_MS && firstSeen !== now;
}

function isLoopingReply(chatId: string, reply: string): boolean {
  const last = lastBotReplyByChat.get(chatId);
  if (last && reply === last) {
    const count = (lastReplyCount.get(chatId) ?? 1) + 1;
    lastReplyCount.set(chatId, count);
    return count >= REPEATED_REPLY_THRESHOLD;
  }
  lastBotReplyByChat.set(chatId, reply);
  lastReplyCount.set(chatId, 1);
  return false;
}

function deLoopMessage(): string {
  return 'Jag verkar ha fastnat i ett svar. Skriv gärna om frågan eller använd /start så jag kan hjälpa dig på rätt sätt.';
}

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
    const chatId = String(update.callback_query?.message?.chat?.id ?? update.message?.chat?.id ?? '');
    const text = String(update.message?.text ?? '').trim();

    if (chatId) {
      if (text && isDuplicate(chatId, text)) {
        await sendTelegram(chatId, 'Jag har redan sett det meddelandet. Jag svarar på det första.');
        return;
      }
      if (isRateLimited(chatId)) {
        await sendTelegram(chatId, 'Jag hinner inte med fler meddelanden just nu. Vänta några sekunder.');
        return;
      }
    }

    if (update.callback_query) {
      const cb = update.callback_query;
      const user = chatId ? await userForChat(chatId) : null;
      const [action, waitpointId] = String(cb.data ?? '').split(':');
      if (user && waitpointId) {
        if (action === 'skip') {
          const skipped = await runWithTenant(user.id, async () => {
            const waitpoint = await prisma.waitpoint.findFirst({
              where: { id: waitpointId, user_id: user.id, status: 'OPEN' },
              select: { id: true, job_key: true },
            });
            if (!waitpoint) return false;
            await resolveWaitpoint({ id: waitpoint.id, resolution: { confirmed: false, mode: 'telegram_skip' } });
            await prisma.job.updateMany({
              where: { id: waitpoint.job_key, user_id: user.id, status: { notIn: ['APPLIED', 'REJECTED'] } },
              data: { status: 'DISCARDED' },
            });
            await prisma.applyTask.updateMany({
              where: { user_id: user.id, job_id: waitpoint.job_key, status: { notIn: ['SUBMITTED_VERIFIED', 'SKIPPED'] } },
              data: { status: 'SKIPPED', phase: 'SKIPPED_BY_USER', lease_until: null, worker_id: null },
            });
            return true;
          });
          await answerCallbackQuery(cb.id, skipped ? 'Jobbet hoppades över.' : 'Uppgiften var redan löst.');
          if (chatId) await sendTelegram(chatId, skipped ? 'Jobbet hoppades över. Autopilot fortsätter med nästa.' : 'Den uppgiften är redan löst eller tillhör inte detta konto.');
        } else {
          await answerCallbackQuery(cb.id);
        }
      } else {
        await answerCallbackQuery(cb.id);
      }
      return;
    }

    const msg = update.message;
    if (!chatId) return;

    const voiceFileId = msg?.voice?.file_id;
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
      await appendTelegramContext(full.id, { role: 'user', text: result.text });
      await sendChatAction(chatId, 'typing');
      const reply = await runTelegramAgent(full, result.text);
      const delivered = isLoopingReply(chatId, reply) ? deLoopMessage() : reply;
      await sendTelegram(chatId, delivered);
      await appendTelegramContext(full.id, { role: 'assistant', text: delivered });
      return;
    }

    if (!text) return;

    // Link handshake: /start <code>
    const startMatch = text.match(/^\/start\s+(\S+)/);
    if (startMatch) {
      const code = startMatch[1];
      const users = await prisma.user.findMany({ select: { id: true, preferences_json: true } });
      const target = users.find((u) => parsePreferences(u.preferences_json).telegram_link_code === code);
      if (target) {
        await mutatePreferences(target.id, (prefs) =>
          sanitizePreferences({ telegram_chat_id: chatId, telegram_link_code: '' }, prefs));
        await sendTelegram(chatId, '*Nexus är kopplat.* Härifrån kan du svara på frågor och godkänna direkt i chatten. Jag meddelar dig när något behöver dig.');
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
    await appendTelegramContext(full.id, { role: 'user', text });

    // Slash commands
    if (text.startsWith('/')) {
      const command = text.split(/\s+/)[0].toLowerCase();
      if (command === '/status') {
        await sendChatAction(chatId, 'typing');
        const reply = await runTelegramAgent(full, 'Vad är status?');
        await sendTelegram(chatId, isLoopingReply(chatId, reply) ? deLoopMessage() : reply);
        return;
      }
      if (command === '/pending') {
        await sendChatAction(chatId, 'typing');
        const reply = await runTelegramAgent(full, 'Vad väntar på mig?');
        await sendTelegram(chatId, isLoopingReply(chatId, reply) ? deLoopMessage() : reply);
        return;
      }
      if (command === '/help') {
        await sendTelegram(chatId, 'Tillgängliga kommandon:\n/status – aktuellt läge\n/pending – vad som väntar på dig\n/apply – godkänn fler jobb att söka\nDu kan också svara på väntande frågor eller skicka röstmeddelanden.');
        return;
      }
      if (command === '/apply') {
        await sendChatAction(chatId, 'typing');
        const reply = await runTelegramAgent(full, 'Godkänn de 10 högst rankade jobben att söka.');
        await sendTelegram(chatId, isLoopingReply(chatId, reply) ? deLoopMessage() : reply);
        return;
      }
    }

    // Fast path: if there are pending profile questions or waitpoints, let the
    // dedicated interpreter try to handle the reply before falling back to the
    // full agent. This makes natural answers like "jag har B-körkort" work.
    const prefs = parsePreferences(full.preferences_json ?? '');
    const hasPending = prefs.apply_requests.length > 0 || (await prisma.waitpoint.count({ where: { user_id: full.id, status: 'OPEN', kind: 'ANSWER_QUESTION' } })) > 0;
    if (hasPending && text.length < 600) {
      await sendChatAction(chatId, 'typing');
      const answerResult = await handleTelegramAnswer(full, text);
      if (answerResult.intent !== 'unrelated' && answerResult.intent !== 'unclear') {
        const delivered = isLoopingReply(chatId, answerResult.reply) ? deLoopMessage() : answerResult.reply;
        await sendTelegram(chatId, delivered);
        await appendTelegramContext(full.id, { role: 'assistant', text: delivered });
        return;
      }
    }

    await sendChatAction(chatId, 'typing');
    const reply = await runTelegramAgent(full, text);
    const delivered = isLoopingReply(chatId, reply) ? deLoopMessage() : reply;
    await sendTelegram(chatId, delivered);
    await appendTelegramContext(full.id, { role: 'assistant', text: delivered });
  });
}
