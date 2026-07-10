/**
 * Lightweight long-polling helper that forwards Telegram updates to the app API.
 * Runs as a separate process so replies feel instant without blocking the heavy
 * apply worker.
 */

const APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:3210';
const WORKER_SECRET = process.env.WORKER_SECRET ?? '';
const INTERVAL_MS = Number(process.env.TELEGRAM_POLL_INTERVAL_MS ?? '5000');

interface TelegramUpdate {
  update_id: number;
  message?: { chat: { id: number }; text?: string; voice?: { file_id: string }; date: number };
  callback_query?: { id: string; data?: string; message?: { chat?: { id: number } } };
}

interface PollState {
  lastUpdateId?: number;
}

async function loadState(): Promise<PollState> {
  try {
    const fs = await import('node:fs/promises');
    const raw = await fs.readFile('.nexus-local/telegram-poll-state.json', 'utf8').catch(() => '{}');
    return JSON.parse(raw) as PollState;
  } catch {
    return {};
  }
}

async function saveState(state: PollState): Promise<void> {
  try {
    const fs = await import('node:fs/promises');
    await fs.writeFile('.nexus-local/telegram-poll-state.json', JSON.stringify(state));
  } catch {
    // best-effort persistence
  }
}

async function pollOnce(state: PollState): Promise<PollState> {
  const offset = state.lastUpdateId ? state.lastUpdateId + 1 : 0;
  try {
    const res = await fetch(`${APP_URL}/api/worker/telegram-poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${WORKER_SECRET}` },
      body: JSON.stringify({ offset, limit: 10 }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.lastUpdateId) {
      return { lastUpdateId: data.lastUpdateId };
    }
  } catch (error) {
    console.error('[telegram-poller] poll failed:', error instanceof Error ? error.message : error);
  }
  return state;
}

async function main() {
  const state = await loadState();
  console.log('[telegram-poller] started', { appUrl: APP_URL, intervalMs: INTERVAL_MS });
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const next = await pollOnce(state);
    if (next.lastUpdateId && next.lastUpdateId !== state.lastUpdateId) {
      state.lastUpdateId = next.lastUpdateId;
      await saveState(state);
    }
    await new Promise((r) => setTimeout(r, INTERVAL_MS));
  }
}

main().catch((e) => {
  console.error('[telegram-poller] fatal:', e);
  process.exit(1);
});
