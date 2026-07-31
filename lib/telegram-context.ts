import { sanitizePreferences } from './preferences';
import { mutatePreferences } from './preferences-store';

export async function appendTelegramContext(
  userId: string,
  turn: { role: 'user' | 'assistant'; text: string },
): Promise<void> {
  // V1 never persists raw chat history: it may contain OTPs, credentials,
  // legal answers or other candidate PII. Durable knowledge belongs in typed,
  // verified facts and one-use waitpoint answers instead.
  void turn;
  await mutatePreferences(userId, (prefs) => {
    if (prefs.telegram_context.length === 0) return prefs;
    return sanitizePreferences({ telegram_context: [] }, prefs);
  });
}

export async function clearTelegramContext(userId: string): Promise<void> {
  await mutatePreferences(userId, (prefs) => sanitizePreferences({ telegram_context: [] }, prefs));
}

export function formatTelegramContext(
  context: Array<{ role: 'user' | 'assistant'; text: string; at: string }>,
): string {
  void context;
  return '';
}
