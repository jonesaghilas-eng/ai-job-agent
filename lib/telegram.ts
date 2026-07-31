/**
 * Telegram notifications — the channel that turns Nexus from "watch the dashboard"
 * into "get a ping only when it matters." One bot token, resolved from the
 * trusted desktop environment or macOS Keychain. SQLite contains metadata only. Each user
 * links her own chat by messaging the bot. Best-effort: never throws.
 */
import { createHash } from 'crypto';
import { prisma } from './db';
import { decryptSecret, maskSecret } from './crypto';
import { logger } from '@/lib/logger';
import { macKeychainAvailable, readKeychainSecret, writeKeychainSecret } from './keychain';
import { runAsOperator } from './tenant';

const TELEGRAM_TOKEN_PROVIDER = 'telegram_bot_token';
export const TELEGRAM_KEYCHAIN_SERVICE = 'com.nexus.desktop.secret';
export const TELEGRAM_KEYCHAIN_ACCOUNT = 'TELEGRAM_BOT_TOKEN';
export const TELEGRAM_KEYCHAIN_REF = 'KEYCHAIN_REF:TELEGRAM_BOT_TOKEN';

let cachedToken: { value: string; at: number } | null = null;

/** Resolve the bot token: trusted host env first, then Keychain (60s cache). */
export async function getBotToken(): Promise<string> {
  if (process.env.TELEGRAM_BOT_TOKEN) return process.env.TELEGRAM_BOT_TOKEN;
  if (cachedToken && Date.now() - cachedToken.at < 60_000) return cachedToken.value;
  try {
    if (!macKeychainAvailable()) return '';
    // The bot belongs to this local Nexus installation, not to whichever
    // candidate profile happened to be created first. Read the installation
    // Keychain entry before consulting legacy tenant-owned metadata.
    let value = await readKeychainSecret(TELEGRAM_KEYCHAIN_SERVICE, TELEGRAM_KEYCHAIN_ACCOUNT) ?? '';
    if (value) {
      cachedToken = { value, at: Date.now() };
      return value;
    }

    const row = await runAsOperator(() => prisma.apiKey.findFirst({
      where: { provider: TELEGRAM_TOKEN_PROVIDER, is_active: true },
      orderBy: { created_at: 'desc' },
    }));
    if (!row) return '';
    // One-way migration for installations that predate Keychain-only storage.
    if (!value && row.ciphertext && row.ciphertext !== TELEGRAM_KEYCHAIN_REF) {
      const legacyValue = decryptSecret(row.ciphertext);
      if (legacyValue) {
        await writeKeychainSecret(TELEGRAM_KEYCHAIN_SERVICE, TELEGRAM_KEYCHAIN_ACCOUNT, legacyValue);
        await runAsOperator(() => prisma.apiKey.update({
          where: { id: row.id },
          data: { ciphertext: TELEGRAM_KEYCHAIN_REF, masked: maskSecret(legacyValue) },
        }));
        value = legacyValue;
      }
    }
    cachedToken = { value, at: Date.now() };
    return value;
  } catch {
    return '';
  }
}

/** Store the bot token in Keychain; SQLite receives non-secret metadata only. */
export async function setBotToken(plaintext: string): Promise<void> {
  await writeKeychainSecret(TELEGRAM_KEYCHAIN_SERVICE, TELEGRAM_KEYCHAIN_ACCOUNT, plaintext);
  // Remove obsolete per-user token metadata. The Keychain entry is the sole
  // source of truth and is deliberately shared only at installation level.
  await runAsOperator(() => prisma.apiKey.deleteMany({ where: { provider: TELEGRAM_TOKEN_PROVIDER } }));
  cachedToken = { value: plaintext, at: Date.now() };
}

const API = async (method: string) => `https://api.telegram.org/bot${await getBotToken()}/${method}`;

export async function telegramConfigured(): Promise<boolean> {
  return Boolean(await getBotToken());
}

export type InlineButton =
  | { text: string; callback_data: string }
  | { text: string; url: string };

/** Send a Markdown message, optionally with inline buttons. Silent no-op on failure. */
export async function sendTelegram(chatId: string, text: string, buttons?: InlineButton[][]): Promise<boolean> {
  if (!chatId || !(await getBotToken())) {
    logger.warn('[telegram] sendTelegram skipped: missing chatId or token');
    return false;
  }
  const basePayload = {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...(buttons && buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
  };
  const url = await API('sendMessage');
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ ...basePayload, parse_mode: 'Markdown' }),
    });
    if (res.ok) return true;
    const body = await res.json().catch(() => null);
    const description = String(body?.description ?? '').toLowerCase();
    // If Telegram couldn't parse the Markdown, fall back to plain text so the
    // message is delivered instead of silently dropped.
    if (res.status === 400 && /parse|entities|markdown|can't parse/i.test(description)) {
      const res2 = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(basePayload),
      });
      if (!res2.ok) {
        const body2 = await res2.json().catch(() => null);
        logger.error('[telegram] sendMessage plain fallback failed:', { status: res2.status, description: body2?.description ?? body2 });
      }
      return res2.ok;
    }
    logger.error('[telegram] sendMessage failed:', { status: res.status, description: body?.description ?? body });
    return false;
  } catch (e) {
    logger.error('[telegram] sendMessage exception:', { error: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

export type ChatAction = 'typing' | 'upload_photo' | 'record_video' | 'upload_video' | 'record_voice' | 'upload_voice' | 'upload_document' | 'choose_sticker' | 'find_location' | 'record_video_note' | 'upload_video_note';

/** Show a "typing…" / "recording voice…" indicator in the chat while the bot works. */
export async function sendChatAction(chatId: string, action: ChatAction): Promise<void> {
  if (!chatId || !(await getBotToken())) return;
  try {
    await fetch(await API('sendChatAction'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, action }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    logger.error('[telegram] sendChatAction exception:', { error: e instanceof Error ? e.message : String(e) });
  }
}

/** Acknowledge a button tap (removes the loading spinner in Telegram). */
export async function answerCallbackQuery(callbackId: string, text?: string): Promise<void> {
  if (!(await getBotToken())) return;
  try {
    const res = await fetch(await API('answerCallbackQuery'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackId, ...(text ? { text } : {}) }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      logger.error('[telegram] answerCallbackQuery failed:', { status: res.status, description: body?.description ?? body });
    }
  } catch (e) {
    logger.error('[telegram] answerCallbackQuery exception:', { error: e instanceof Error ? e.message : String(e) });
  }
}

/** Webhook secret derived from the bot token — no extra env/DB to keep in sync. */
export async function webhookSecret(): Promise<string> {
  const token = await getBotToken();
  return token ? createHash('sha256').update(`nexus-wh:${token}`).digest('hex').slice(0, 32) : '';
}

/** Point the bot's updates at our webhook (enables two-way replies/buttons). */
export async function setWebhook(url: string, secret: string): Promise<boolean> {
  if (!(await getBotToken())) {
    logger.warn('[telegram] setWebhook skipped: missing token');
    return false;
  }
  try {
    const res = await fetch(await API('setWebhook'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, secret_token: secret, allowed_updates: ['message', 'callback_query'] }),
    });
    const j = await res.json().catch(() => null);
    if (!j?.ok) {
      logger.error('[telegram] setWebhook failed:', { status: res.status, description: j?.description ?? j });
    }
    return Boolean(j?.ok);
  } catch (e) {
    logger.error('[telegram] setWebhook exception:', { error: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

/** The bot's @username, for building the t.me deep link. */
export async function getBotUsername(): Promise<string | null> {
  if (!(await getBotToken())) {
    logger.warn('[telegram] getBotUsername skipped: missing token');
    return null;
  }
  try {
    const res = await fetch(await API('getMe'), { signal: AbortSignal.timeout(10_000) });
    const j = await res.json().catch(() => null);
    if (!j?.ok) {
      logger.error('[telegram] getMe failed:', { status: res.status, description: j?.description ?? j });
    }
    return j?.ok && j.result?.username ? String(j.result.username) : null;
  } catch (e) {
    logger.error('[telegram] getMe exception:', { error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/**
 * Poll recent bot updates for a `/start <code>` message and return the chat id
 * that sent it. Lets us link a user WITHOUT a hosted webhook: she taps the deep
 * link (sends `/start <code>`), we read it back here. Codes are short-lived.
 */
export async function findChatIdForLinkCode(code: string): Promise<string | null> {
  if (!code || !(await getBotToken())) {
    logger.warn('[telegram] findChatIdForLinkCode skipped: missing code or token');
    return null;
  }
  try {
    const res = await fetch(await API('getUpdates') + '?limit=100&timeout=0', { signal: AbortSignal.timeout(15_000) });
    const j = await res.json().catch(() => null);
    if (!j?.ok || !Array.isArray(j.result)) {
      logger.error('[telegram] getUpdates failed:', { status: res.status, description: j?.description ?? j });
      return null;
    }
    // Newest first — take the latest chat that sent our code.
    for (const upd of [...j.result].reverse()) {
      const msg = upd.message ?? upd.edited_message;
      const text = String(msg?.text ?? '');
      if (text.includes(code) && msg?.chat?.id != null) return String(msg.chat.id);
    }
    return null;
  } catch (e) {
    logger.error('[telegram] getUpdates exception:', { error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}
