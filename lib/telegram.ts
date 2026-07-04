/**
 * Telegram notifications — the channel that turns Nexus from "watch the dashboard"
 * into "get a ping only when it matters." One operator bot token (TELEGRAM_BOT_TOKEN);
 * each user links her own chat by messaging the bot. Best-effort: never throws.
 */

const API = (method: string) => `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`;

export function telegramConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN);
}

/** Send a Markdown message to a chat. Silent no-op if unconfigured/failed. */
export async function sendTelegram(chatId: string, text: string): Promise<boolean> {
  if (!telegramConfigured() || !chatId) return false;
  try {
    const res = await fetch(API('sendMessage'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown', disable_web_page_preview: true }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** The bot's @username, for building the t.me deep link. */
export async function getBotUsername(): Promise<string | null> {
  if (!telegramConfigured()) return null;
  try {
    const res = await fetch(API('getMe'), { signal: AbortSignal.timeout(10_000) });
    const j = await res.json().catch(() => null);
    return j?.ok && j.result?.username ? String(j.result.username) : null;
  } catch {
    return null;
  }
}

/**
 * Poll recent bot updates for a `/start <code>` message and return the chat id
 * that sent it. Lets us link a user WITHOUT a hosted webhook: she taps the deep
 * link (sends `/start <code>`), we read it back here. Codes are short-lived.
 */
export async function findChatIdForLinkCode(code: string): Promise<string | null> {
  if (!telegramConfigured() || !code) return null;
  try {
    const res = await fetch(API('getUpdates') + '?limit=100&timeout=0', { signal: AbortSignal.timeout(15_000) });
    const j = await res.json().catch(() => null);
    if (!j?.ok || !Array.isArray(j.result)) return null;
    // Newest first — take the latest chat that sent our code.
    for (const upd of [...j.result].reverse()) {
      const msg = upd.message ?? upd.edited_message;
      const text = String(msg?.text ?? '');
      if (text.includes(code) && msg?.chat?.id != null) return String(msg.chat.id);
    }
    return null;
  } catch {
    return null;
  }
}
