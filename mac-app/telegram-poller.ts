/**
 * Robust single-instance long-polling helper that forwards Telegram updates to
 * the app API. Runs as a separate process so replies feel instant without
 * blocking the heavy apply worker.
 */

import fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import path from 'node:path';

const APP_URL = process.env.APP_URL ?? 'http://127.0.0.1:3210';
const WORKER_SECRET = process.env.WORKER_SECRET ?? '';
const INTERVAL_MS = Number(process.env.TELEGRAM_POLL_INTERVAL_MS ?? '5000');
const STATE_DIR = process.env.NEXUS_STATE_DIR ?? '.nexus-data';
const PID_FILE = path.join(STATE_DIR, 'telegram-poller.pid');

interface PollState {
  lastUpdateId?: number;
}

interface PollResult {
  state: PollState;
  ok: boolean;
}

let shuttingDown = false;
let lastLoggedError = '';
let lastOutboxDrainAt = 0;
let lastHeartbeatAt = 0;
const INSTANCE_ID = process.env.NEXUS_TELEGRAM_INSTANCE_ID || `telegram-${process.pid}`;

async function sendHeartbeat(status: 'STARTING' | 'HEALTHY' | 'DEGRADED' | 'STOPPED', error?: string) {
  if (status === 'HEALTHY' && Date.now() - lastHeartbeatAt < 15_000) return;
  lastHeartbeatAt = Date.now();
  await fetch(`${APP_URL}/api/worker/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${WORKER_SECRET}` },
    body: JSON.stringify({
      service: 'telegram',
      instanceId: INSTANCE_ID,
      status,
      buildSha: process.env.NEXUS_BUILD_SHA || 'local',
      configHash: process.env.NEXUS_CONFIG_HASH || '',
      success: status === 'HEALTHY',
      error: error || null,
      details: {
        releaseId: process.env.NEXUS_RELEASE_ID || 'unversioned',
        schemaVersion: process.env.NEXUS_SCHEMA_VERSION || 'unversioned',
        schemaHash: process.env.NEXUS_SCHEMA_HASH || 'UNLOCKED',
        dependencyHash: process.env.NEXUS_DEPENDENCY_HASH || 'UNLOCKED',
      },
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
}

async function drainOutbox(): Promise<void> {
  if (Date.now() - lastOutboxDrainAt < 10_000) return;
  lastOutboxDrainAt = Date.now();
  try {
    await fetch(`${APP_URL}/api/worker/outbox/drain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${WORKER_SECRET}` },
      body: JSON.stringify({ limit: 25 }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    // Incoming polling owns connectivity logging; the durable rows remain pending.
  }
}

async function isProcessAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function acquireLock(): Promise<void> {
  await fs.mkdir(STATE_DIR, { recursive: true });
  // Try to create the lock file atomically. On POSIX this is a real O_CREAT|O_EXCL
  // atomic create; if it already exists, we get EEXIST.
  let acquired = false;
  try {
    const fh = await fs.open(PID_FILE, 'wx', 0o600);
    await fh.writeFile(String(process.pid));
    await fh.close();
    acquired = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      // Lock file exists. Check if the owner is alive before deciding it's stale.
      try {
        const raw = await fs.readFile(PID_FILE, 'utf8');
        const pid = parseInt(raw.trim(), 10);
        if (pid && !Number.isNaN(pid) && await isProcessAlive(pid)) {
          console.error(`[telegram-poller] another instance already running (pid ${pid}); exiting`);
          process.exit(0);
        }
        console.warn(`[telegram-poller] removing stale lock from pid ${pid}`);
        await fs.unlink(PID_FILE).catch(() => {});
        // Try again once
        const fh = await fs.open(PID_FILE, 'wx', 0o600);
        await fh.writeFile(String(process.pid));
        await fh.close();
        acquired = true;
      } catch (retryErr) {
        const retryCode = (retryErr as NodeJS.ErrnoException).code;
        if (retryCode === 'EEXIST') {
          console.error('[telegram-poller] another instance beat us to the lock; exiting');
          process.exit(0);
        }
        throw retryErr;
      }
    } else {
      throw err;
    }
  }
  if (!acquired) {
    console.error('[telegram-poller] could not acquire lock; exiting');
    process.exit(0);
  }
  // Make sure we release the lock if we crash
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGHUP'] as NodeJS.Signals[]) {
    process.on(signal, () => {
      shuttingDown = true;
      try {
        releaseLockSync();
      } finally {
        process.exit(0);
      }
    });
  }
  process.on('exit', () => { releaseLockSync(); });
}

async function releaseLock(): Promise<void> {
  try {
    const raw = await fs.readFile(PID_FILE, 'utf8').catch(() => '');
    if (raw.trim() === String(process.pid)) {
      await fs.unlink(PID_FILE).catch(() => {});
    }
  } catch {
    // best-effort
  }
}

function releaseLockSync(): void {
  try {
    const raw = fsSync.readFileSync(PID_FILE, 'utf8');
    if (raw.trim() === String(process.pid)) {
      try { fsSync.unlinkSync(PID_FILE); } catch {}
    }
  } catch {
    // best-effort
  }
}

async function loadState(): Promise<PollState> {
  try {
    const raw = await fs.readFile(path.join(STATE_DIR, 'telegram-poll-state.json'), 'utf8').catch(() => '{}');
    return JSON.parse(raw) as PollState;
  } catch {
    return {};
  }
}

async function saveState(state: PollState): Promise<void> {
  try {
    await fs.writeFile(path.join(STATE_DIR, 'telegram-poll-state.json'), JSON.stringify(state));
  } catch {
    // best-effort persistence
  }
}

async function pollOnce(state: PollState): Promise<PollResult> {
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
      return { state: { lastUpdateId: data.lastUpdateId }, ok: true };
    }
    if (res.ok) return { state, ok: true };
    const rejectedMsg = `app poll rejected: ${res.status} ${data?.error ?? 'unknown error'}`;
    if (rejectedMsg !== lastLoggedError) {
      console.error('[telegram-poller]', rejectedMsg);
      lastLoggedError = rejectedMsg;
    }
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
    const unavailableMsg = ['app unavailable', error instanceof Error ? error.message : error, cause].filter(Boolean).join(': ');
    if (unavailableMsg !== lastLoggedError) {
      console.error('[telegram-poller]', unavailableMsg);
      lastLoggedError = unavailableMsg;
    }
  }
  return { state, ok: false };
}

async function main() {
  await acquireLock();
  await sendHeartbeat('STARTING');
  const state = await loadState();
  let failures = 0;
  let healthySeconds = 0;
  console.log('[telegram-poller] started', { appUrl: APP_URL, intervalMs: INTERVAL_MS, pid: process.pid });
  for (;;) {
    if (shuttingDown) break;
    const result = await pollOnce(state);
    await drainOutbox();
    const next = result.state;
    if (next.lastUpdateId && next.lastUpdateId !== state.lastUpdateId) {
      state.lastUpdateId = next.lastUpdateId;
      await saveState(state);
    }
    if (result.ok) {
      await sendHeartbeat('HEALTHY');
      failures = 0;
      healthySeconds += Math.max(1, Math.round(INTERVAL_MS / 1000));
    } else {
      await sendHeartbeat('DEGRADED', lastLoggedError || 'Telegram polling failed');
      failures = Math.min(failures + 1, 8);
      // reset healthySeconds on failures so failures eventually decay after a long healthy streak
      healthySeconds = Math.max(0, healthySeconds - 30);
    }
    // Decay failures one step after 5 minutes of healthy polling
    if (healthySeconds >= 300 && failures > 0) {
      failures = Math.max(0, failures - 1);
      healthySeconds = 0;
    }
    const delay = result.ok ? INTERVAL_MS : Math.min(60_000, INTERVAL_MS * 2 ** failures);
    if (!shuttingDown) {
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  await sendHeartbeat('STOPPED');
  await releaseLock();
}

main().catch((e) => {
  console.error('[telegram-poller] fatal:', e);
  releaseLockSync();
  process.exit(1);
});
