/**
 * Nexus apply worker (Railway).
 *
 * Browser mechanics ONLY — it never holds provider keys. For each queued job it
 * opens the application page, reads/fills the form, uses Browserbase/Stagehand as
 * an AI assist layer when ordinary selectors fail, submits when the app has an
 * autopilot/ready mandate, and only marks success after a real portal signal.
 */
import { chromium, type Browser, type BrowserContext, type ElementHandle, type Frame, type Page } from 'playwright';
import Browserbase from '@browserbasehq/sdk';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP_URL = (process.env.APP_URL ?? '').replace(/\/$/, '');
const WORKER_SECRET = process.env.WORKER_SECRET ?? '';
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? '60000');
const GMAIL_CONFIRMATION_SWEEP_MS = Number(process.env.GMAIL_CONFIRMATION_SWEEP_MS ?? String(5 * 60 * 1000));
const MAINTENANCE_SWEEP_MS = Number(process.env.MAINTENANCE_SWEEP_MS ?? String(60 * 1000));
const HEADLESS = process.env.HEADLESS !== 'false';

// ── Discreet mode: quiet hours + a daily application cap ────────────────────
// QUIET_HOURS="23-7" → don't apply between 23:00 and 07:00 (Europe/Stockholm) so
// the Mac stays quiet and cool at night. DAILY_APPLY_CAP caps real submits/day so
// it never floods employers. Both are checked at the top of every poll cycle.
// Env values are the FALLBACK — the user configures these live in the app
// (Kör agenten → Automation & schema); the worker polls /api/worker/settings
// every ~5 min and app values override env without a restart.
let QUIET_HOURS = process.env.QUIET_HOURS ?? '23-7';
let DAILY_APPLY_CAP = Number(process.env.DAILY_APPLY_CAP ?? '40');
let lastSettingsFetch = 0;
async function refreshRuntimeSettingsIfDue(): Promise<void> {
  const now = Date.now();
  if (now - lastSettingsFetch < 5 * 60 * 1000) return;
  lastSettingsFetch = now;
  try {
    const s = await api<{ quietHours?: string; dailyApplyCap?: number }>('/api/worker/settings');
    const prevQ = QUIET_HOURS, prevC = DAILY_APPLY_CAP;
    if (typeof s.quietHours === 'string') QUIET_HOURS = s.quietHours;
    if (typeof s.dailyApplyCap === 'number' && s.dailyApplyCap > 0) DAILY_APPLY_CAP = s.dailyApplyCap;
    if (QUIET_HOURS !== prevQ || DAILY_APPLY_CAP !== prevC) {
      console.log(`[${stamp()}] [settings] Uppdaterat från appen: tysta timmar="${QUIET_HOURS || '24/7'}", dagligt tak=${DAILY_APPLY_CAP}`);
    }
  } catch { /* settings poll is best-effort; keep current values */ }
}
const stockholmHour = (d: Date): number =>
  Number(new Intl.DateTimeFormat('sv-SE', { hour: '2-digit', hour12: false, timeZone: 'Europe/Stockholm' }).format(d));
const stockholmDay = (d = new Date()): string =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' }).format(d);
function inQuietHours(d = new Date()): boolean {
  const m = QUIET_HOURS.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!m) return false;
  const start = Number(m[1]) % 24, end = Number(m[2]) % 24;
  const h = stockholmHour(d);
  return start <= end ? h >= start && h < end : h >= start || h < end;
}
let submitsToday = 0;
let submitsDay = '';
function rollDay(): void { const d = stockholmDay(); if (d !== submitsDay) { submitsDay = d; submitsToday = 0; } }
function noteSubmit(): void { rollDay(); submitsToday++; }
function dailyCapReached(): boolean { rollDay(); return submitsToday >= DAILY_APPLY_CAP; }
let lastIdleLog = 0;
function idleLog(msg: string): void { const n = Date.now(); if (n - lastIdleLog > 10 * 60 * 1000) { lastIdleLog = n; console.log(msg); } }
const USER_AGENT =
  process.env.USER_AGENT ??
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
// Local fallback profile (used only when Browserbase isn't configured).
const USER_DATA_DIR = process.env.USER_DATA_DIR ?? './nexus-profile';

// Managed cloud browser (Browserbase). The worker keeps this code path for an
// explicit future opt-in, but local Stagehand is the default because Browserbase
// quota must never stop the apply queue.
const BB_API_KEY = process.env.BROWSERBASE_API_KEY ?? '';
const BB_PROJECT_ID = process.env.BROWSERBASE_PROJECT_ID ?? '';
const BB_CONTEXT_ID = process.env.BROWSERBASE_CONTEXT_ID ?? '';
const BROWSERBASE_WORKER_ENABLED = process.env.BROWSERBASE_WORKER_ENABLED === 'true';
const useBrowserbase = BROWSERBASE_WORKER_ENABLED && Boolean(BB_API_KEY);
const REQUIRE_BROWSERBASE = process.env.REQUIRE_BROWSERBASE === 'true';
const APPLY_BROWSER_MODE = (process.env.APPLY_BROWSER_MODE ?? 'local').toLowerCase();
const BROWSERBASE_ESCALATION_ENABLED = process.env.BROWSERBASE_ESCALATION_ENABLED === 'true';

// `npm start -- --login` (or LOGIN_MODE=true): sign in ONCE so the session persists.
// With Browserbase it prints a live-view URL; locally it opens a visible browser.
const LOGIN_MODE = process.argv.includes('--login') || process.env.LOGIN_MODE === 'true';
const IS_MAIN = Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
const LOGIN_URLS = (process.env.LOGIN_URLS ?? 'https://www.linkedin.com/login')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const MAX_RETRIES = Number(process.env.MAX_RETRIES ?? '3'); // fail-safe retries for transient errors
const MAX_FORM_STEPS = Number(process.env.MAX_FORM_STEPS ?? '6'); // multi-page forms: Teamtailor, Workday, etc.
const HUMAN_HANDOFF_TIMEOUT_MS = Number(process.env.HUMAN_HANDOFF_TIMEOUT_MS ?? String(10 * 60 * 1000));
const HUMAN_HANDOFF_POLL_MS = Number(process.env.HUMAN_HANDOFF_POLL_MS ?? '5000');
const WORKER_CONCURRENCY = Math.max(1, Number(process.env.WORKER_CONCURRENCY ?? (useBrowserbase ? '3' : '1')));
const browserbaseProject = () => (BB_PROJECT_ID ? { projectId: BB_PROJECT_ID } : {});
const STAGEHAND_ENABLED = process.env.STAGEHAND_ENABLED !== 'false';
const STAGEHAND_MODEL = process.env.STAGEHAND_MODEL ?? 'openai/gpt-5';
// Local Stagehand: run the AI act/observe/extract layer without Browserbase. The
// reliable path is "Stagehand owns Chromium"; CDP-attach stays opt-in only.
const STAGEHAND_LOCAL = process.env.STAGEHAND_LOCAL !== 'false';
const STAGEHAND_LOCAL_OWNED = process.env.STAGEHAND_LOCAL_OWNED !== 'false';
const STAGEHAND_LLM_API_KEY = process.env.STAGEHAND_LLM_API_KEY ?? '';
// DeepSeek is OpenAI-compatible — point Stagehand's LLM client at its endpoint so the
// DOM observe/act layer runs on DeepSeek (no OpenAI/Anthropic, no vision needed).
const STAGEHAND_LLM_BASE_URL = process.env.STAGEHAND_LLM_BASE_URL ?? 'https://api.deepseek.com/v1';
const STAGEHAND_LOCAL_MODEL = process.env.STAGEHAND_LOCAL_MODEL ?? 'deepseek-chat';
const STAGEHAND_CDP_PORT = Number(process.env.STAGEHAND_CDP_PORT ?? '9222');
// Local Stagehand via CDP is intentionally guarded behind a second flag. Empirical
// verification showed that exposing CDP for a Playwright persistent context breaks
// Playwright's own control pipe in our Railway setup. Keep it off unless we later
// refactor to Stagehand-owned browser sessions.
const STAGEHAND_LOCAL_CDP = process.env.STAGEHAND_LOCAL_CDP === 'true';
const stagehandLocalReady = STAGEHAND_ENABLED && STAGEHAND_LOCAL && STAGEHAND_LOCAL_CDP;
const STAGEHAND_MODE = (process.env.STAGEHAND_MODE ?? 'dom') as 'dom' | 'hybrid';
const STAGEHAND_MAX_STEPS = Number(process.env.STAGEHAND_MAX_STEPS ?? '8');
const STAGEHAND_TOOL_TIMEOUT_MS = Number(process.env.STAGEHAND_TOOL_TIMEOUT_MS ?? '45000');
const STAGEHAND_OWNED_MAX_STEPS = Number(process.env.STAGEHAND_OWNED_MAX_STEPS ?? '28');
// DeepSeek is text-only: fail fast on hung tools (a dead CDP frame otherwise burns
// 90s × 28 steps) and hard-cap the whole owned run so the chain reaches normal retry/diagnostics.
const STAGEHAND_OWNED_TOOL_TIMEOUT_MS = Number(process.env.STAGEHAND_OWNED_TOOL_TIMEOUT_MS ?? '30000');
const STAGEHAND_OWNED_DEADLINE_MS = Number(process.env.STAGEHAND_OWNED_DEADLINE_MS ?? String(6 * 60 * 1000));
// Production default: deterministic Playwright first, Stagehand as assist/fallback.
// Stagehand-first is powerful but less predictable around login/reset-code flows.
const STAGEHAND_OWNED_FIRST = process.env.STAGEHAND_OWNED_FIRST === 'true';
const INBOX_VERIFICATION_TIMEOUT_MS = Number(process.env.INBOX_VERIFICATION_TIMEOUT_MS ?? String(90 * 1000));
const INBOX_VERIFICATION_POLL_MS = Number(process.env.INBOX_VERIFICATION_POLL_MS ?? '7000');
const BROWSERBASE_CAPTCHA_WAIT_MS = Number(process.env.BROWSERBASE_CAPTCHA_WAIT_MS ?? '45000');
const SKYVERN_API_KEY = process.env.SKYVERN_API_KEY ?? '';
// Cloud lives at https://api.skyvern.com and serves `/v1/...`. A SELF-HOSTED
// Skyvern (see ../skyvern-local) ALSO serves the modern run API at the root
// (`/v1/run/tasks`, `/v1/runs/{id}` — verified via its openapi.json; only some
// legacy routes sit under `/api`). So point SKYVERN_BASE_URL at
// `http://<host>:8000` with NO suffix — the paths below resolve for both.
const SKYVERN_BASE_URL = (process.env.SKYVERN_BASE_URL ?? 'https://api.skyvern.com').replace(/\/$/, '');
// Skyvern is currently opt-in only. Swedish job flows rarely need a CAPTCHA
// cloud agent, and a disabled Skyvern layer was adding noisy "fallback missing"
// events. Set SKYVERN_ENABLED=true + SKYVERN_API_KEY to re-enable later.
const SKYVERN_ENABLED = process.env.SKYVERN_ENABLED === 'true' && Boolean(SKYVERN_API_KEY);
const SKYVERN_ENGINE = process.env.SKYVERN_ENGINE ?? 'skyvern-2.0';
const SKYVERN_MAX_STEPS = Number(process.env.SKYVERN_MAX_STEPS ?? '25');
// Trial-tier Skyvern runs queue + reason slowly; 8 min gave up mid-run and the
// chain fell through to Playwright on the SAME form (duplicate hazard). Wait
// longer, and on timeout CANCEL the cloud run before anything else may touch the job.
const SKYVERN_TIMEOUT_MS = Number(process.env.SKYVERN_TIMEOUT_MS ?? String(20 * 60 * 1000));
const SKYVERN_POLL_MS = Number(process.env.SKYVERN_POLL_MS ?? '10000');
const SKYVERN_PROXY_LOCATION = process.env.SKYVERN_PROXY_LOCATION ?? 'RESIDENTIAL';
const SKYVERN_LOCAL_MANAGED = process.env.SKYVERN_LOCAL_MANAGED === 'true';
const SKYVERN_LOCAL_IDLE_MS = Number(process.env.SKYVERN_LOCAL_IDLE_MS ?? String(5 * 60 * 1000));
const SKYVERN_COMPOSE_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../skyvern-local/docker-compose.yml');
const DOCKER_BIN = fs.existsSync('/Applications/Docker.app/Contents/Resources/bin/docker')
  ? '/Applications/Docker.app/Contents/Resources/bin/docker'
  : 'docker';
let skyvernIdleTimer: ReturnType<typeof setTimeout> | null = null;

// Login mode doesn't need the app; the normal worker does.
if (IS_MAIN && !LOGIN_MODE && (!APP_URL || !WORKER_SECRET)) {
  console.error('APP_URL and WORKER_SECRET are required.');
  process.exit(1);
}

interface Session {
  context: BrowserContext;
  sessionId?: string;
  liveViewUrl?: string;
  connectUrl?: string;
  close: () => Promise<void>;
}

type BrowserRuntime = 'local' | 'browserbase';

function safeProfileKey(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, '_').slice(0, 120) || 'default';
}

function localProfileKey(item: QueueItem): string {
  return item.userId || item.applyAccount?.email || 'unknown-user';
}

function clearStaleProfileLocks(profileKey = 'shared'): void {
  const profileDir = path.join(USER_DATA_DIR, safeProfileKey(profileKey));
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'DevToolsActivePort']) {
    try { fs.rmSync(path.join(profileDir, name), { force: true }); } catch { /* best effort */ }
  }
}

/**
 * Acquire a browser context. Prefer the managed cloud browser (persistent login +
 * anti-bot) when configured; otherwise fall back to a local persistent profile.
 */
// tsx/esbuild transpiles this file with keepNames: every inner `const helper = () =>`
// in a page.evaluate closure gets wrapped in a __name(...) call that only exists in
// the Node module scope. Playwright serializes the closure with fn.toString(), so in
// the page __name is undefined and the evaluate throws ReferenceError — silently, when
// the call site has .catch(). Defining the shim in every document makes all serialized
// closures work as written. (String script so the shim itself can't be transformed.)
const NAME_SHIM_SCRIPT = String.raw`globalThis.__name = globalThis.__name || ((fn, name) => { try { Object.defineProperty(fn, 'name', { value: name, configurable: true }); } catch (e) {} return fn; });`;

// For pages we did not create (Stagehand's own browser): inject the shim into the
// CURRENT document right before running serialized-closure evaluates on it.
async function ensurePageNameShim(page: { evaluate(fn: string): Promise<unknown> }): Promise<void> {
  await page.evaluate(NAME_SHIM_SCRIPT).catch(() => {});
}

async function acquire(headless: boolean, contextId?: string, runtime: BrowserRuntime = 'local', profileKey = 'shared'): Promise<Session> {
  if (runtime === 'browserbase') {
    const ctxId = contextId || BB_CONTEXT_ID;
    const bb = new Browserbase({ apiKey: BB_API_KEY });
    const session = await bb.sessions.create({
      ...browserbaseProject(),
      keepAlive: true,
      ...(ctxId ? { browserSettings: { context: { id: ctxId, persist: true } } } : {}),
    });
    const browser: Browser = await chromium.connectOverCDP(session.connectUrl);
    const context = browser.contexts()[0] ?? (await browser.newContext());
    await context.addInitScript(NAME_SHIM_SCRIPT);
    const debug = await bb.sessions.debug(session.id).catch(() => null);
    const liveViewUrl = debug?.debuggerFullscreenUrl;
    console.log(`Connected to cloud browser (session ${session.id}).`);
    return { context, sessionId: session.id, liveViewUrl, connectUrl: session.connectUrl, close: async () => { await browser.close().catch(() => {}); } };
  }
  const profileDir = path.join(USER_DATA_DIR, safeProfileKey(profileKey));
  const context = await chromium.launchPersistentContext(profileDir, {
    headless,
    userAgent: USER_AGENT,
    viewport: { width: 1280, height: 900 },
    locale: 'sv-SE',
    timezoneId: 'Europe/Stockholm',
    acceptDownloads: true,
    ignoreHTTPSErrors: true,
    // Legitimate browser-realism (the Browserbase "avoid triggering CAPTCHA" part):
    // present as a normal Chrome instead of advertising Playwright automation, so
    // real job applications aren't needlessly challenged. This is NOT solving or
    // evading a specific CAPTCHA — just not looking like a bot up front.
    // Drop --enable-automation (realism). When local Stagehand is on, ALSO drop
    // Playwright's default --remote-debugging-pipe so Chromium serves the HTTP
    // /json CDP endpoint on the port — otherwise Stagehand's attach 404s.
    ignoreDefaultArgs: stagehandLocalReady
      ? ['--enable-automation', '--remote-debugging-pipe']
      : ['--enable-automation'],
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      // Watchable window: when visible (headful), open at a fixed, out-of-the-way
      // spot so the user can drag it to its own macOS Space and glance at it.
      ...(headless ? [] : ['--window-position=60,90', '--window-size=1320,1000']),
      // Expose a CDP port so local Stagehand can attach to THIS same browser (shared
      // session/cookies) and drive the same page. Only added when local Stagehand is on.
      ...(stagehandLocalReady ? [`--remote-debugging-port=${STAGEHAND_CDP_PORT}`] : []),
    ],
  });
  await context.addInitScript(NAME_SHIM_SCRIPT);
  // Drop the obvious navigator.webdriver automation tell that anti-bot scripts key on.
  await context.addInitScript(() => {
    try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch { /* noop */ }
  });
  // Watch-mode overlay: when the window is visible, draw an "AI cursor" that follows
  // the agent's mouse and flash + narrate every element it clicks / fills, so a
  // non-technical user can literally see what it is doing. Pure cosmetic DOM with
  // pointer-events:none — it never intercepts input or affects form detection.
  if (!headless) {
    await context.addInitScript(() => {
      try {
        if ((window as unknown as { __nexusViz?: boolean }).__nexusViz) return;
        (window as unknown as { __nexusViz?: boolean }).__nexusViz = true;
        const cur = document.createElement('div');
        cur.style.cssText = 'position:fixed;z-index:2147483647;width:24px;height:24px;margin:-12px 0 0 -12px;border-radius:50%;background:rgba(43,124,255,.30);border:2px solid #2b7cff;pointer-events:none;left:-80px;top:-80px;transition:left .12s ease,top .12s ease,transform .07s;box-shadow:0 0 0 2px rgba(255,255,255,.7)';
        const label = document.createElement('div');
        label.style.cssText = 'position:fixed;z-index:2147483647;left:10px;bottom:10px;max-width:70vw;padding:7px 12px;border-radius:9px;background:rgba(18,20,28,.92);color:#fff;font:600 13px/1.35 -apple-system,system-ui,sans-serif;pointer-events:none;opacity:0;transition:opacity .2s';
        const mount = () => { const b = document.body || document.documentElement; b.appendChild(cur); b.appendChild(label); };
        if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
        let ht: ReturnType<typeof setTimeout>;
        const say = (t: string) => { label.textContent = '🤖 ' + t; label.style.opacity = '1'; clearTimeout(ht); ht = setTimeout(() => { label.style.opacity = '0'; }, 1900); };
        const move = (x: number, y: number) => { cur.style.left = x + 'px'; cur.style.top = y + 'px'; };
        const flash = (el: Element | null) => {
          if (!el || !(el as HTMLElement).getBoundingClientRect) return;
          const r = (el as HTMLElement).getBoundingClientRect();
          const box = document.createElement('div');
          box.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;border:2px solid #2b7cff;border-radius:6px;background:rgba(43,124,255,.12);transition:opacity .5s;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px';
          (document.body || document.documentElement).appendChild(box);
          setTimeout(() => { box.style.opacity = '0'; }, 350);
          setTimeout(() => box.remove(), 900);
        };
        const desc = (el: Element | null) => {
          if (!el) return 'element';
          const a = el as HTMLElement;
          const t = a.getAttribute?.('aria-label') || a.getAttribute?.('name') || a.getAttribute?.('placeholder') || a.id || a.textContent || a.tagName;
          return String(t).trim().slice(0, 44) || a.tagName;
        };
        addEventListener('mousemove', (e) => { cur.style.transform = 'scale(1)'; move(e.clientX, e.clientY); }, true);
        addEventListener('mousedown', (e) => { cur.style.transform = 'scale(.7)'; move(e.clientX, e.clientY); flash(e.target as Element); say('klickar: ' + desc(e.target as Element)); }, true);
        addEventListener('focusin', (e) => { flash(e.target as Element); say('fokuserar: ' + desc(e.target as Element)); }, true);
        addEventListener('input', (e) => { say('fyller i: ' + desc(e.target as Element)); }, true);
      } catch { /* overlay must never break the page */ }
    });
  }
  return { context, close: async () => { await context.close().catch(() => {}); } };
}

/** Type a value at a randomized human pace, so instant robotic fills don't flag. */
async function humanType(handle: ElementHandle, value: string): Promise<void> {
  await handle.click({ timeout: 4000 }).catch(() => {});
  for (const ch of value) {
    await handle.type(ch, { delay: 35 + Math.random() * 85 }).catch(() => {});
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Circuit breaker: once Browserbase reports quota exhaustion (or repeated session
// failures) stop CHOOSING it for a while, instead of burning every retry attempt on
// a dead escalation path (that's how tasks maxed out to FAILED). Local is the
// fallback — never a dead end.
let browserbaseUnavailableUntil = 0;
function browserbaseAvailable(): boolean {
  return useBrowserbase && Date.now() >= browserbaseUnavailableUntil;
}

function browserbaseAcquirePhase(error: unknown): { phase: string; title: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (/402|free plan|minutes limit|quota|payment|required|upgrade/i.test(message)) {
    browserbaseUnavailableUntil = Date.now() + 6 * 60 * 60 * 1000; // quota: back off 6h
    console.log('Browserbase quota exhausted — running local-only for 6h.');
    return {
      phase: 'BROWSERBASE_QUOTA_EXHAUSTED',
      title: 'Browserbase-kvot slut',
      message,
    };
  }
  browserbaseUnavailableUntil = Math.max(browserbaseUnavailableUntil, Date.now() + 10 * 60 * 1000); // transient: 10m
  return {
    phase: 'BROWSERBASE_SESSION_FAILED',
    title: 'Kunde inte öppna Browserbase',
    message,
  };
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  // Always bound the call so a slow/hung server can never freeze the worker.
  const res = await fetch(`${APP_URL}${path}`, {
    ...init,
    signal: AbortSignal.timeout(60_000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${WORKER_SECRET}`,
      ...(init?.headers ?? {}),
    },
  });
  const json = (await res.json().catch(() => ({}))) as T & { success?: boolean; error?: string };
  if (!res.ok || json.success === false) {
    throw new Error(json.error ?? `Request ${path} failed (${res.status})`);
  }
  return json;
}

async function reportFailed(jobKey: string, reason: string): Promise<void> {
  try {
    await api('/api/worker/failed', { method: 'POST', body: JSON.stringify({ jobKey, reason }) });
  } catch (e) {
    console.error('reportFailed error:', e instanceof Error ? e.message : e);
  }
}

async function reportSkipped(jobKey: string, reason: string, detail?: string): Promise<void> {
  try {
    await api('/api/worker/skipped', { method: 'POST', body: JSON.stringify({ jobKey, reason, detail }) });
  } catch (e) {
    console.error('reportSkipped error:', e instanceof Error ? e.message : e);
  }
}

async function notifyUser(
  jobKey: string,
  kind: 'completed' | 'unverified' | 'blocked' | 'failed' | 'skipped',
  detail?: string,
): Promise<void> {
  try {
    await api('/api/worker/notify', {
      method: 'POST',
      body: JSON.stringify({ jobKey, kind, detail: detail?.slice(0, 1200) }),
    });
  } catch (e) {
    console.error(`[job ${jobKey}] notify user failed:`, e instanceof Error ? e.message : e);
  }
}

let lastGmailConfirmationSweepAt = 0;
let nextGmailConfirmationSweepAt = 0;
let gmailConfirmationSweepRunning = false;

async function sweepGmailConfirmationsIfDue(): Promise<void> {
  if (GMAIL_CONFIRMATION_SWEEP_MS <= 0) return;
  if (gmailConfirmationSweepRunning) return;
  const now = Date.now();
  if (now < nextGmailConfirmationSweepAt) return;
  if (now - lastGmailConfirmationSweepAt < GMAIL_CONFIRMATION_SWEEP_MS) return;
  lastGmailConfirmationSweepAt = now;
  gmailConfirmationSweepRunning = true;
  try {
    const res = await api<{
      sweep?: { checked: number; matched: number; verified: number; skippedNoGmail: number; needsReconnect?: unknown[]; errors?: unknown[] };
    }>('/api/worker/gmail-confirmations', {
      method: 'POST',
      body: JSON.stringify({ limit: 50 }),
    });
    const sweep = res.sweep;
    if (sweep && (sweep.checked > 0 || sweep.verified > 0 || (sweep.errors?.length ?? 0) > 0)) {
      console.log(
        `Gmail confirmation sweep: checked=${sweep.checked}, matched=${sweep.matched}, ` +
        `verified=${sweep.verified}, noGmail=${sweep.skippedNoGmail}, reconnect=${sweep.needsReconnect?.length ?? 0}, ` +
        `errors=${sweep.errors?.length ?? 0}`,
      );
    }
    if (sweep && sweep.verified === 0 && (sweep.needsReconnect?.length ?? 0) > 0) {
      // Until the user reconnects Gmail with gmail.modify/readonly, repeated sweeps only
      // burn calls and log noise. The manual UI button still works immediately.
      nextGmailConfirmationSweepAt = Date.now() + 60 * 60 * 1000;
    } else {
      nextGmailConfirmationSweepAt = 0;
    }
  } catch (e) {
    console.error('gmail confirmation sweep failed:', e instanceof Error ? e.message : e);
  } finally {
    gmailConfirmationSweepRunning = false;
  }
}

// Daily Telegram digest. Cheap to call often — the app endpoint dedupes per day
// per user, so we just poke it every ~30 min and it sends at most once a day.
let lastDigestPokeAt = 0;
async function sendDigestIfDue(): Promise<void> {
  const now = Date.now();
  if (now - lastDigestPokeAt < 30 * 60 * 1000) return;
  lastDigestPokeAt = now;
  try {
    await api('/api/worker/digest', { method: 'POST', body: JSON.stringify({}) });
  } catch (e) {
    console.error('digest poke failed:', e instanceof Error ? e.message : e);
  }
}

let lastMaintenanceSweepAt = 0;
let nextMaintenanceSweepAt = 0;
let maintenanceSweepRunning = false;

// Auto-trigger: ping /api/worker/trigger-agent periodically so sourcing keeps
// the queue fed without manual "Kör agenten". The route itself decides whether
// the queue is hungry — this is just the heartbeat.
const AUTO_TRIGGER_EVERY_MS = Number(process.env.AUTO_TRIGGER_EVERY_MS ?? String(180 * 60 * 1000));
let lastAutoTriggerAt = 0;
let autoTriggerRunning = false;
async function triggerAgentIfDue(): Promise<void> {
  if (AUTO_TRIGGER_EVERY_MS <= 0 || autoTriggerRunning) return;
  const now = Date.now();
  if (now - lastAutoTriggerAt < AUTO_TRIGGER_EVERY_MS) return;
  lastAutoTriggerAt = now;
  autoTriggerRunning = true;
  try {
    const res = await api<{ triggered?: boolean; reason?: string }>('/api/worker/trigger-agent', { method: 'POST', body: '{}' });
    if (res?.triggered) console.log(`[${stamp()}] [auto-trigger] Sourcing startad — kön var hungrig.`);
    else idleLog(`[auto-trigger] Ingen sourcing behövdes (${res?.reason ?? 'okänt'}).`);
  } catch (e) {
    console.error('[auto-trigger] misslyckades:', e instanceof Error ? e.message : e);
  } finally {
    autoTriggerRunning = false;
  }
}

async function maintenanceSweepIfDue(): Promise<void> {
  if (MAINTENANCE_SWEEP_MS <= 0) return;
  if (maintenanceSweepRunning) return;
  const now = Date.now();
  if (now < nextMaintenanceSweepAt) return;
  if (now - lastMaintenanceSweepAt < MAINTENANCE_SWEEP_MS) return;
  lastMaintenanceSweepAt = now;
  maintenanceSweepRunning = true;
  try {
    const res = await api<{
      staleTasks?: number;
      staleSubmissionIntents?: number;
      refreshedRuns?: number;
      inboxVerification?: {
        checked: number;
        found: number;
        requeued: number;
        skippedNoGmail: number;
        needsReconnect?: unknown[];
        errors?: unknown[];
      };
    }>('/api/worker/maintenance', {
      method: 'POST',
      body: JSON.stringify({ limit: 100 }),
    });
    const inbox = res.inboxVerification;
    if (
      (res.staleTasks ?? 0) > 0 ||
      (res.staleSubmissionIntents ?? 0) > 0 ||
      (inbox && (inbox.checked > 0 || inbox.found > 0 || (inbox.needsReconnect?.length ?? 0) > 0 || (inbox.errors?.length ?? 0) > 0))
    ) {
      console.log(
        `Maintenance sweep: staleTasks=${res.staleTasks ?? 0}, ` +
        `staleSubmissionIntents=${res.staleSubmissionIntents ?? 0}, refreshedRuns=${res.refreshedRuns ?? 0}, ` +
        `inboxChecked=${inbox?.checked ?? 0}, inboxFound=${inbox?.found ?? 0}, inboxRequeued=${inbox?.requeued ?? 0}, ` +
        `inboxNoGmail=${inbox?.skippedNoGmail ?? 0}, inboxReconnect=${inbox?.needsReconnect?.length ?? 0}, inboxErrors=${inbox?.errors?.length ?? 0}`,
      );
    }
    if (
      (res.staleTasks ?? 0) === 0 &&
      (res.staleSubmissionIntents ?? 0) === 0 &&
      (inbox?.found ?? 0) === 0 &&
      (inbox?.requeued ?? 0) === 0 &&
      (inbox?.errors?.length ?? 0) === 0 &&
      (inbox?.needsReconnect?.length ?? 0) > 0
    ) {
      nextMaintenanceSweepAt = Date.now() + 30 * 60 * 1000;
    } else {
      nextMaintenanceSweepAt = 0;
    }
  } catch (e) {
    console.error('maintenance sweep failed:', e instanceof Error ? e.message : e);
  } finally {
    maintenanceSweepRunning = false;
  }
}

/** Stream one human-readable step to the live visualizer. Best-effort telemetry. */
// Per-job run journal: every report() line is also recorded here so terminal
// states can emit a QUALITY REPORT (what was filled, which engine, how it was
// verified) without threading state through every call site.
const runJournals = new Map<string, Array<{ t: number; step: string; detail?: string }>>();
function journalFor(jobKey: string): Array<{ t: number; step: string; detail?: string }> {
  let j = runJournals.get(jobKey);
  if (!j) { j = []; runJournals.set(jobKey, j); }
  return j;
}

/**
 * Failure diagnosis: WHY it failed and WHAT fixes it. A bare "misslyckades"
 * teaches nothing — every non-success names its root cause and the next step,
 * so the user (or the system) can remove the obstacle instead of re-rolling.
 */
function diagnoseOutcome(phase: string, lastEvents: Array<{ step: string; detail?: string }>): { varfor: string; atgard: string } | null {
  const hay = `${phase} ${lastEvents.slice(-12).map((e) => `${e.step} ${e.detail ?? ''}`).join(' | ')}`;
  const RULES: Array<{ re: RegExp; varfor: string; atgard: string }> = [
    { re: /EMPTY_FORM_LOOP|Formuläret tomt.*Formuläret tomt/i,
      varfor: 'Portalen renderade aldrig några formulärfält — tungt JS-flöde, bot-skydd eller så är annonsen stängd/tillsatt.',
      atgard: 'Systemet provar e-postansökan om adress finns; annars kontrollera om annonsen fortfarande är öppen.' },
    { re: /NO_FORM_FOUND/i,
      varfor: 'Ingen ansökningsväg hittades på sidan (extern vidarelänk, endast e-post, eller stängd annons).',
      atgard: 'E-postansökan används när en adress finns i annonsen; annars är jobbet sannolikt inte sökbart online.' },
    { re: /PAGE_LOAD/i,
      varfor: 'Ansökningssidan gick inte att ladda (nere, långsam eller blockerar datacenter-IP).',
      atgard: 'Återförsöks automatiskt; kvarstår det behövs Browserbase (residential IP).' },
    { re: /CAPTCHA/i,
      varfor: 'CAPTCHA/bot-skydd stoppade flödet.',
      atgard: 'Jobbet återförsöks med lokal diagnostik. Kvarstår det behövs inloggad browserprofil eller manuell kontroll.' },
    { re: /LOGIN|AUTH|verifieringskod|magic.?link/i,
      varfor: 'Portalen kräver konto/inloggning med verifieringssteg som inte kunde slutföras automatiskt.',
      atgard: 'Logga in en gång via live-vyn — sessionen sparas i browserprofilen och återanvänds för alla framtida jobb på portalen.' },
    { re: /REQUIRED_CV|CV.*inte bevisas/i,
      varfor: 'Ett obligatoriskt CV-fält kunde inte bevisas bifogat (custom uppladdningswidget).',
      atgard: 'Widgeten behöver en portal-specifik hanterare — diagnostik sparad i patchkön.' },
    { re: /MISSING_TRUTHFUL|Behöver sann information|required field.*missing|Obligatoriska fält saknas/i,
      varfor: 'Formuläret kräver uppgifter som saknas i din profil (fabriceras aldrig).',
      atgard: 'Fälten har lagts till i Profil → Ansökningsinfo — fyll i dem så klarar nästa försök hela vägen.' },
    { re: /LEASE_EXPIRED/i,
      varfor: 'Körningen avbröts av en omstart/deploy mitt i arbetet.',
      atgard: 'Återupptas automatiskt av nästa ledig worker.' },
    { re: /SUBMIT.*UNVERIFIED|unverified/i,
      varfor: 'Submit klickades men portalen visade ingen läsbar bekräftelse (vissa visar bara ett mejl).',
      atgard: 'Kolla om du fått bekräftelsemejl — då är den skickad. Jobbet omkörs inte automatiskt (dubbelspärr).' },
  ];
  for (const r of RULES) if (r.re.test(hay)) return { varfor: r.varfor, atgard: r.atgard };
  return null;
}

/** Compile a compact human-readable quality report from the run journal. */
function buildRunReport(jobKey: string, status: string, phase: string): string {
  const j = runJournals.get(jobKey) ?? [];
  if (j.length === 0) return `${status} · ${phase}`;
  const minutes = Math.max(1, Math.round((Date.now() - j[0].t) / 60000));
  const engines: string[] = [];
  if (j.some((e) => /Stagehand-superagent startar/.test(e.step))) engines.push('AI-agent (DeepSeek)');
  if (j.some((e) => /Analyserar sida/.test(e.step))) engines.push('Playwright');
  const filled = j.filter((e) => /^Fyllde \d+ av \d+/.test(e.step) && e.detail)
    .flatMap((e) => (e.detail ?? '').split(' · '))
    .filter((label, i, arr) => label && arr.indexOf(label) === i)
    .slice(0, 12);
  const agentFilled = j.some((e) => /fillForm|Lokal Stagehand efterreparation/.test(`${e.step} ${e.detail ?? ''}`));
  // CV truth: journal events OR the DOM snapshot (agent uploads leave no journal
  // line, which mislabeled verified applications as "inget CV-fält").
  const snapshotHasFile = (answerSnapshots.get(jobKey) ?? []).some((qa) => /Fil bifogad/i.test(qa.a));
  const cv = j.some((e) => /Laddade upp CV|CV återbifogat/.test(e.step)) || snapshotHasFile ? 'CV uppladdat' : 'inget CV-fält sett';
  const verifyEvent = j.find((e) => /Skickade ansökan \(bekräftad/.test(e.step) || /Verifierad via portalens ansökningslista/.test(e.step));
  const verification = verifyEvent
    ? /ansökningslista/.test(verifyEvent.step) ? 'verifierad i portalens ansökningslista'
      : /Stagehand/.test(verifyEvent.step) ? 'verifierad på kvittosidan (AI-agent)'
        : 'verifierad på kvittosidan'
    : status === 'SUBMITTED_VERIFIED' ? 'verifierad' : 'ingen portalbekräftelse sedd';
  const blockers = j.filter((e) => /Pausad|parkeras|Behöver sann information|kunde inte bevisas/.test(e.step)).map((e) => e.step).slice(0, 3);
  const diagnosis = status !== 'SUBMITTED_VERIFIED' ? diagnoseOutcome(phase, j) : null;
  const parts = [
    status === 'SUBMITTED_VERIFIED' ? '✅ Skickad och verifierad' : status === 'SUBMIT_UNVERIFIED' ? '⚠️ Skickad men obekräftad' : status === 'BLOCKED_HUMAN' ? '⏸ Väntar på dig' : status === 'FAILED' ? '❌ Misslyckades' : status,
    verification,
    engines.length ? `motor: ${engines.join(' → ')}` : '',
    filled.length ? `fält: ${filled.join(', ')}` : agentFilled ? 'fält ifyllda av AI-agenten' : '',
    cv,
    blockers.length ? `hinder: ${blockers.join('; ')}` : '',
    diagnosis ? `VARFÖR: ${diagnosis.varfor}` : '',
    diagnosis ? `NÄSTA STEG: ${diagnosis.atgard}` : '',
    `${minutes} min`,
  ].filter(Boolean);
  // Examinable detail: the exact question→answer pairs the worker filled in, so
  // the user can audit every application ("what did it actually write?").
  const qa = (answerSnapshots.get(jobKey) ?? [])
    .slice(0, 18)
    .map((x) => `• ${x.q.slice(0, 60)}: ${x.a.slice(0, 90)}`);
  const base = parts.join(' · ');
  return (qa.length ? `${base}\nIFYLLT:\n${qa.join('\n')}` : base).slice(0, 2600);
}

// Resource frugality: each report() is a Vercel invocation + a JobEvent row.
// Repeated identical events within a short window (agent retry loops emit the
// same line many times) are logged locally but not re-sent.
const recentReports = new Map<string, number>();
/** Real wall-clock timestamp (Europe/Stockholm) so the tracker shows true times. */
function stamp(): string {
  return new Intl.DateTimeFormat('sv-SE', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Europe/Stockholm' }).format(new Date());
}
async function report(jobKey: string, step: string, detail?: string): Promise<void> {
  console.log(`[${stamp()}] [job ${jobKey}] ${step}${detail ? ` — ${detail}` : ''}`);
  const j = journalFor(jobKey);
  j.push({ t: Date.now(), step, detail });
  if (j.length > 250) j.splice(0, j.length - 250);
  const key = `${jobKey}|${step}|${detail ?? ''}`;
  const now = Date.now();
  const last = recentReports.get(key);
  if (last && now - last < 45_000) return;
  recentReports.set(key, now);
  if (recentReports.size > 500) {
    for (const [k, t] of recentReports) { if (now - t > 120_000) recentReports.delete(k); }
  }
  try {
    await api('/api/worker/event', { method: 'POST', body: JSON.stringify({ jobKey, step, detail }) });
  } catch {
    // telemetry must never break the worker
  }
}

async function reportTask(
  item: QueueItem,
  status: 'QUEUED' | 'PREPARING' | 'BROWSER_RUNNING' | 'RETRY_SCHEDULED' | 'BLOCKED_HUMAN' | 'SUBMIT_UNVERIFIED' | 'SUBMITTED_VERIFIED' | 'FAILED' | 'SKIPPED',
  phase: string,
  detail?: {
    provider?: string;
    liveViewUrl?: string | null;
    browserSessionId?: string | null;
    stageReport?: unknown;
    lastError?: string | null;
  },
): Promise<void> {
  if (!item.applyTaskId) return;
  try {
    await api('/api/worker/apply-tasks/update', {
      method: 'POST',
      body: JSON.stringify({
        taskId: item.applyTaskId,
        jobKey: item.jobKey,
        status,
        phase,
        provider: detail?.provider,
        liveViewUrl: detail?.liveViewUrl,
        browserSessionId: detail?.browserSessionId,
        stageReport: detail?.stageReport,
        lastError: detail?.lastError,
      }),
    });
  } catch (e) {
    console.error(`[job ${item.jobKey}] apply task update failed:`, e instanceof Error ? e.message : e);
  }
  // Terminal state → publish the QUALITY REPORT: what was filled, which engine,
  // how it was verified, blockers and duration. This is the per-job receipt the
  // user evaluates the agent's work by.
  if (['SUBMITTED_VERIFIED', 'SUBMIT_UNVERIFIED', 'BLOCKED_HUMAN', 'FAILED', 'SKIPPED'].includes(status)) {
    const summary = buildRunReport(item.jobKey, status, phase);
    const answers = answerSnapshots.get(item.jobKey) ?? [];
    runJournals.delete(item.jobKey);
    answerSnapshots.delete(item.jobKey);
    try {
      await api('/api/worker/event', {
        method: 'POST',
        body: JSON.stringify({ jobKey: item.jobKey, step: 'Slutrapport', detail: summary, data: { answers, status, phase } }),
      });
    } catch { /* telemetry must never break the worker */ }
    // Always notify the user on Telegram when a job reaches a terminal state.
    // The worker itself has no Telegram token, so it asks the app to send.
    const notifyKind: Record<string, 'completed' | 'unverified' | 'blocked' | 'failed' | 'skipped'> = {
      SUBMITTED_VERIFIED: 'completed',
      SUBMIT_UNVERIFIED: 'unverified',
      BLOCKED_HUMAN: 'blocked',
      FAILED: 'failed',
      SKIPPED: 'skipped',
    };
    void notifyUser(item.jobKey, notifyKind[status], summary).catch(() => {});
    // Self-improvement: record which engine produced this outcome on this provider
    // so future runs pick the historically successful engine order.
    const engine = /STAGEHAND/i.test(phase) ? 'stagehand' : /SKYVERN/i.test(phase) ? 'skyvern' : 'playwright';
    const provider = detail?.provider || providerForUrl(item.applyUrl);
    try {
      await api('/api/worker/engine-outcome', {
        method: 'POST',
        body: JSON.stringify({ jobKey: item.jobKey, provider, engine, ok: status === 'SUBMITTED_VERIFIED' }),
      });
    } catch { /* learning must never break the worker */ }
  }
}

type InboxVerification =
  | { found: false; reason?: string; detail?: string }
  | {
      found: true;
      kind: 'code' | 'magic_link';
      code?: string;
      magicLink?: string;
      subject?: string;
      from?: string;
    };

async function fetchInboxVerification(item: QueueItem, provider: string): Promise<InboxVerification> {
  const res = await api<{ verification: InboxVerification }>('/api/worker/inbox-verification', {
    method: 'POST',
    body: JSON.stringify({
      jobKey: item.jobKey,
      provider,
      applyUrl: item.applyUrl,
      expectedEmail: item.applyAccount?.email ?? null,
    }),
  });
  return res.verification;
}

async function fillSplitCodeInputs(page: Page, code: string): Promise<boolean> {
  const digits = code.trim().split('');
  if (digits.length < 4) return false;
  for (const root of pageRoots(page)) {
    const ok = await root.evaluate((value) => {
      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && !(el as HTMLInputElement).disabled;
      };
      const inputs = Array.from(document.querySelectorAll('input'))
        .filter((el) => {
          const input = el as HTMLInputElement;
          const type = (input.type || 'text').toLowerCase();
          if (!['text', 'tel', 'number', ''].includes(type)) return false;
          if (!visible(input)) return false;
          const label = `${input.name} ${input.id} ${input.placeholder} ${input.autocomplete}`.toLowerCase();
          return input.maxLength <= 1 || /otp|code|kod|token|verification|bekräft/.test(label);
        }) as HTMLInputElement[];
      const oneChar = inputs.filter((input) => input.maxLength === 1 || input.clientWidth < 80);
      if (oneChar.length < value.length || value.length < 4) return false;
      oneChar.slice(0, value.length).forEach((input, idx) => {
        input.focus();
        input.value = value[idx] ?? '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      return true;
    }, digits).catch(() => false);
    if (ok) return true;
  }
  return false;
}

async function fillInboxCode(page: Page, code: string): Promise<boolean> {
  const filled = await fillVisibleEverywhere(page, [
    'input[autocomplete="one-time-code"]',
    'input[name*="code" i]',
    'input[id*="code" i]',
    'input[placeholder*="code" i]',
    'input[name*="kod" i]',
    'input[id*="kod" i]',
    'input[placeholder*="kod" i]',
    'input[name*="token" i]',
    'input[id*="token" i]',
    'input[type="tel"]',
  ], code);
  if (filled > 0) return true;
  return await fillSplitCodeInputs(page, code);
}

async function continueWithInboxVerification(page: Page, item: QueueItem, beforeUrl: string, provider: string): Promise<boolean> {
  const deadline = Date.now() + INBOX_VERIFICATION_TIMEOUT_MS;
  let lastReason = 'no_code_yet';
  // ONE event at start — the per-poll countdown ("7s kvar", "15s kvar", …) flooded
  // the activity feed with a line every cycle.
  await report(item.jobKey, 'Söker verifieringskod i Gmail', `väntar upp till ${Math.round(INBOX_VERIFICATION_TIMEOUT_MS / 1000)}s`);
  while (Date.now() < deadline) {
    const verification = await fetchInboxVerification(item, provider).catch((error) => ({
      found: false as const,
      reason: error instanceof Error ? error.message : String(error),
    }));
    if (verification.found && verification.kind === 'magic_link' && verification.magicLink) {
      await report(item.jobKey, 'Öppnar magic-link från Gmail', verification.subject ?? verification.from ?? 'inbox');
      await page.goto(verification.magicLink, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1500);
      return page.url() !== beforeUrl || !isHardVerificationBlockerText(await bodyText(page));
    }
    if (verification.found && verification.kind === 'code' && verification.code) {
      await report(item.jobKey, 'Fyller verifieringskod från Gmail', verification.subject ?? verification.from ?? 'inbox');
      const filled = await fillInboxCode(page, verification.code);
      if (!filled) {
        lastReason = 'code_found_but_field_not_found';
      } else {
        await clickAction(page, ['Verifiera', 'Bekräfta', 'Fortsätt', 'Skicka', 'Logga in', 'Verify', 'Confirm', 'Continue', 'Submit']);
        await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
        await page.waitForTimeout(1500);
        const text = await bodyText(page);
        if (page.url() !== beforeUrl || !isHardVerificationBlockerText(text)) return true;
        lastReason = 'code_filled_but_verification_still_visible';
      }
    } else if (!verification.found) {
      lastReason = verification.reason ?? 'no_code_yet';
    }
    await sleep(INBOX_VERIFICATION_POLL_MS);
  }
  await report(item.jobKey, 'Ingen användbar verifieringskod hittades', lastReason);
  return false;
}

/** Persist a rich failure to the patch queue (DeadLetter) after we've tried hard. */
async function deadLetter(
  jobKey: string,
  step: string,
  error: string,
  diagnostics?: Record<string, unknown>,
): Promise<void> {
  try {
    await api('/api/worker/deadletter', { method: 'POST', body: JSON.stringify({ jobKey, step, error, diagnostics }) });
  } catch (e) {
    console.error('deadLetter post failed:', e instanceof Error ? e.message : e);
  }
}

/**
 * Rich failure diagnostics for the patch queue: the landing URL, page title, a DOM
 * text snapshot, and a compressed screenshot (base64) so a failure is debuggable
 * after the fact — not just an error string.
 */
async function capture(page: Page, extra?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const diag: Record<string, unknown> = { ...(extra ?? {}) };
  try { diag.url = page.url(); } catch { /* page gone */ }
  try { diag.title = await page.title(); } catch { /* ignore */ }
  try {
    const text = await page.locator('body').innerText({ timeout: 3000 });
    diag.domText = text.replace(/\s+/g, ' ').slice(0, 3000);
  } catch { /* ignore */ }
  try {
    const buf = await page.screenshot({ type: 'jpeg', quality: 40 });
    if (buf.length < 400_000) diag.screenshot = `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch { /* ignore */ }
  return diag;
}

/**
 * Did the submit actually land? Don't assume a click == success. Look for success
 * URL patterns or confirmation copy (SV/EN). Returns false when we can't tell, so
 * the caller can flag it for review instead of silently claiming success.
 */
export async function verifySubmitted(page: Page, beforeUrl: string): Promise<boolean> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const url = page.url();
    // URL tokens must be CONFIRMATION-specific. "application"/"klar"/"complete" match
    // plain form URLs (ApplicationForm.aspx marked BILIA applied without submitting).
    if (url !== beforeUrl && /thank|tack\b|success|received|confirmation|submitted/i.test(url)) return true;
    let text = '';
    try { text = await page.locator('body').innerText({ timeout: 3000 }); } catch { /* ignore */ }
    if (/(tack för din ansökan|tack för att du ansökte|tack för ditt meddelande|tack.*vi (har )?(tagit emot|mottagit)|ansökan (har )?(skickats|mottagits|registrerats|tagits emot)|din ansökan är (skickad|mottagen|registrerad)|vi har (tagit emot|mottagit) din ansökan|bekräftelse.*ansökan|vi (hör|återkommer|kontaktar) (av oss|dig)|thank you for (your )?appl|thanks for applying|thank you.*message|thanks.*we('|’)ll be in touch|form (was )?sent successfully|message (was )?(sent|received)|application (was )?(received|submitted|sent|complete)|your application has been|we('|’)ve received your application|we have received your application)/i.test(text)) {
      return true;
    }
    const selectorHit = await page.evaluate(() => {
      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const successSelectors = [
        '.wpcf7-mail-sent-ok',
        '.wpcf7 form.sent .wpcf7-response-output',
        '.elementor-message-success',
        '.wpforms-confirmation-container-full',
        '.wpforms-confirmation-scroll',
        '.gform_confirmation_message',
        '.ff-message-success',
        '.frm_message',
        '.success',
        '.submitted',
        '[data-testid*="success" i]',
        '[class*="success" i]',
        '[role="status"]',
        '[aria-live]',
      ];
      return successSelectors.some((selector) => {
        const nodes = Array.from(document.querySelectorAll(selector));
        return nodes.some((node) => visible(node) && /(tack|thank|sent|success|mottag|skick|received|confirmation|klart|done)/i.test(node.textContent || ''));
      });
    }).catch(() => false);
    if (selectorHit) return true;
    await page.waitForTimeout(1000);
  }
  return false;
}

/**
 * Soft success: a submit that CONSUMED the form (no fillable fields remain) with no
 * visible validation errors is almost certainly through, even without a "thank you"
 * string. Accepting this instead of re-submitting is what lifts the completion rate
 * AND avoids double-applying. Conservative on purpose — requires the form to be gone
 * (a multi-step "Next" still shows fields, so it won't false-positive).
 */
async function softSubmitSuccess(page: Page): Promise<boolean> {
  if ((await visibleValidationErrors(page)).length > 0) return false;
  const remaining = await countFillableFields(page).catch(() => 1);
  return remaining === 0;
}

/**
 * Ground-truth Q&A snapshot of the form AS THE PAGE SEES IT (works for every
 * engine — this reads the DOM, not what an engine believes it typed). Captured
 * right before submit and attached to the Slutrapport so the user can audit
 * exactly which questions were answered with what. Passwords/hidden excluded.
 */
async function snapshotFormAnswers(page: { evaluate: <R>(fn: () => R) => Promise<R> }): Promise<Array<{ q: string; a: string }>> {
  try {
    return await page.evaluate(() => {
      const text = (n: Element | null) => n?.textContent?.replace(/\s+/g, ' ').trim() || '';
      const visible = (el: Element) => {
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const labelFor = (el: Element) => {
        const e = el as HTMLInputElement;
        return (
          (e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '') ||
          text(e.closest('label')) ||
          e.getAttribute('aria-label') ||
          text(e.closest('.field, .form-group, .form-field, fieldset, div')?.querySelector('label, legend, .label') ?? null) ||
          e.getAttribute('placeholder') ||
          e.name || e.id || ''
        ).slice(0, 110);
      };
      const out: Array<{ q: string; a: string }> = [];
      const seen = new Set<string>();
      for (const el of Array.from(document.querySelectorAll('input, textarea, select')) as Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) {
        const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
        if (['hidden', 'password', 'submit', 'button', 'image', 'reset'].includes(type)) continue;
        if (!visible(el)) continue;
        const q = labelFor(el);
        if (!q) continue;
        let a = '';
        if (type === 'checkbox' || type === 'radio') {
          if (!(el as HTMLInputElement).checked) continue;
          a = (el as HTMLInputElement).value && (el as HTMLInputElement).value !== 'on'
            ? (el as HTMLInputElement).value
            : 'Ja (ikryssad)';
        } else if (el.tagName.toLowerCase() === 'select') {
          a = text((el as HTMLSelectElement).selectedOptions?.[0] ?? null) || (el as HTMLSelectElement).value;
        } else if (type === 'file') {
          a = (el as HTMLInputElement).files?.length ? `Fil bifogad: ${(el as HTMLInputElement).files![0].name}` : '';
        } else {
          a = String((el as HTMLInputElement | HTMLTextAreaElement).value || '');
        }
        a = a.replace(/\s+/g, ' ').trim().slice(0, 140);
        if (!a) continue;
        const key = `${q}|${a}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ q, a });
        if (out.length >= 40) break;
      }
      return out;
    });
  } catch {
    return [];
  }
}

// Latest pre-submit snapshot per job, attached to the terminal Slutrapport.
const answerSnapshots = new Map<string, Array<{ q: string; a: string }>>();

/**
 * Secondary page-based proof (privacy-first — no inbox access): when the portal
 * has a candidate account, its "Mina ansökningar / My applications" list is a
 * first-party receipt. Navigate there in the SAME session and look for the job
 * title. Read-only: navigates and returns; never clicks actions in the list.
 */
async function verifyViaApplicationsList(page: Page, jobTitle: string): Promise<boolean> {
  try {
    const link = await findAction(page, ['mina ansökningar', 'my applications', 'mina sidor', 'application status', 'ansökningsstatus', 'candidate home']);
    if (!link) return false;
    const beforeUrl = page.url();
    await link.click({ timeout: 5000 }).catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const text = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
    // Match on a meaningful prefix of the title (lists truncate long titles).
    const needle = jobTitle.trim().slice(0, 24).toLowerCase();
    const found = needle.length >= 6 && text.toLowerCase().includes(needle)
      && /(skickad|inskickad|mottagen|under granskning|received|submitted|in review|applied)/i.test(text);
    if (found) return true;
    // Not found — go back so the caller's page state is untouched.
    await page.goto(beforeUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    return false;
  } catch {
    return false;
  }
}

async function visibleValidationErrors(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const selectors = [
      '.wpcf7-not-valid-tip',
      '.wpcf7 form.invalid .wpcf7-response-output',
      '.elementor-message-danger',
      '.wpforms-error',
      '.gfield_validation_message',
      '.validation_message',
      '.error',
      '[class*="error" i]',
      '[class*="invalid" i]',
      '[class*="critical" i]',
      '[data-error]',
      '.invalid-feedback',
      '[role="alert"]',
      '[aria-invalid="true"]',
    ];
    const errors = new Set<string>();
    for (const selector of selectors) {
      for (const node of Array.from(document.querySelectorAll(selector))) {
        if (!visible(node)) continue;
        const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (text && /(required|obligator|måste|saknas|invalid|fel|error|valid|fyll|ange|required field|not valid)/i.test(text)) {
          errors.add(text.slice(0, 220));
        }
      }
    }
    for (const el of Array.from(document.querySelectorAll('input, textarea, select')) as Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) {
      if (!visible(el) || !('validationMessage' in el) || !el.validationMessage) continue;
      errors.add(el.validationMessage.slice(0, 220));
    }
    return Array.from(errors).slice(0, 8);
  }).catch(() => []);
}

interface BrowserHealth { provider: string; status: 'unknown' | 'logged_in' | 'logged_out' | 'blocked'; loginUrl: string; lastCheckedAt?: string | null; detail?: string | null }
interface BrowserCookie { name: string; value: string; domain: string; path?: string; expires?: number; httpOnly?: boolean; secure?: boolean; sameSite?: 'Strict' | 'Lax' | 'None' }
export interface ApplyAccount { name?: string | null; email?: string | null; phone?: string | null; password?: string | null; autoCreate?: boolean }
export interface QueueItem {
  applyTaskId?: string;
  applyRunId?: string;
  attemptCount?: number;
  phase?: string | null;
  userId?: string;
  jobKey: string;
  applyUrl: string;
  title: string;
  company: string;
  contextId?: string | null;
  autoSubmit?: boolean;
  readyToSubmit?: boolean;
  browserHealth?: BrowserHealth[];
  applyAccount?: ApplyAccount;
  // Personal-info map the user filled in the Profile tab (phone, address, salary, …)
  // used to fill form fields; grows as the agent requests missing fields.
  applyProfile?: Record<string, string>;
  // One-job answers supplied from a waitpoint (verification code, magic link text).
  // These are never reusable profile facts.
  transientAnswers?: Record<string, string>;
  // The job owner's browser-agent model key (decrypted server-side) so the local DOM-assist can
  // run on the user's own model without any secret set on the worker.
  stagehandLlm?: { apiKey: string; baseUrl?: string; model?: string; provider?: string } | null;
  // Self-improvement memory: per-provider outcome counts per engine, plumbed from
  // the owner's preferences. Written back via /api/worker/engine-outcome.
  engineStats?: Record<string, Record<string, { ok: number; fail: number; lastAt: string }>>;
  // Persisted Skyvern recency (survives worker deploys) for the credit guard.
  skyvernLastRunAt?: string | null;
}
interface RawField { name: string; label?: string; type?: string; options?: string[]; required?: boolean }
interface FieldAnswer { name: string; value: string; confident: boolean; reason?: string }
interface FilledField { label: string; value: string }
interface MissingField { label: string; name?: string; reason: string; required?: boolean }
interface PageClassification {
  provider: string;
  pageKind: 'form' | 'login' | 'captcha' | 'confirmation' | 'external_listing' | 'unknown';
  blockers: string[];
}
interface StageReport {
  step: number;
  url: string;
  provider: string;
  pageKind: PageClassification['pageKind'];
  fields: number;
  uploads: number;
  missing: number;
}
interface EmbeddedApplicationInfo {
  applicationUrl?: string;
  closed?: boolean;
  reason?: string;
}

function providerForUrl(url: string): string {
  const u = url.toLowerCase();
  if (/teamtailor/.test(u)) return 'Teamtailor';
  if (/linkedin/.test(u)) return 'LinkedIn';
  if (/arbetsformedlingen|platsbanken|jobtech/.test(u)) return 'Platsbanken';
  if (/workday|myworkdayjobs/.test(u)) return 'Workday';
  if (/greenhouse/.test(u)) return 'Greenhouse';
  return 'Generic';
}

function chooseBrowserRuntime(item: QueueItem): BrowserRuntime {
  if (!useBrowserbase) return 'local';
  if (APPLY_BROWSER_MODE === 'local') return 'local';
  if (APPLY_BROWSER_MODE === 'browserbase' || APPLY_BROWSER_MODE === 'cloud') return 'browserbase';
  // Tiered cloud escalation is opt-in. Browserbase quota failures must never
  // silently turn normal retries into a dead cloud path.
  if (!BROWSERBASE_ESCALATION_ENABLED) return 'local';
  // Circuit breaker open (quota/session failures) → local, so retries aren't wasted.
  if (!browserbaseAvailable()) return 'local';

  const provider = providerForUrl(item.applyUrl);
  const health = item.browserHealth?.find((h) => h.provider === provider);
  if ((item.phase ?? '').startsWith('ESCALATE_BROWSERBASE')) return 'browserbase';
  if (health?.status === 'blocked') return 'browserbase';
  if ((item.attemptCount ?? 0) >= 2) return 'browserbase';
  if (provider === 'LinkedIn' || provider === 'Workday') return 'browserbase';
  return 'local';
}

function shouldEscalateWithBrowserbase(item: QueueItem, phase: string): boolean {
  if (!useBrowserbase) return false;
  if (!BROWSERBASE_ESCALATION_ENABLED) return false;
  if (!browserbaseAvailable() || !item.contextId) return false;
  if ((item.phase ?? '').startsWith('ESCALATE_BROWSERBASE')) return false;
  if (phase.startsWith('ESCALATE_BROWSERBASE')) return false;
  if (/CAPTCHA|LOGIN_HANDOFF|MISSING_TRUTHFUL|JOB_CLOSED|BROWSERBASE|EMAIL_|SUBMIT_CONFIRMATION_REQUIRED/.test(phase)) return false;
  return true;
}

function ensureStagehandChromePath(): void {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return;
  try {
    const executablePath = chromium.executablePath();
    if (executablePath && fs.existsSync(executablePath)) {
      process.env.CHROME_PATH = executablePath;
    }
  } catch {
    // Stagehand will report the actionable startup error if Playwright has no browser.
  }
}

function normalizeApplyUrl(url: string): string {
  if (/careers\.oniverse\.it\/en-US\//i.test(url)) return url.replace('/en-US/', '/en-GB/');
  return url;
}

function decodeEmbeddedUrl(raw: string): string {
  return raw
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .replace(/&amp;/g, '&')
    .trim();
}

function absolutizeUrl(raw: string, baseUrl: string): string | undefined {
  const decoded = decodeEmbeddedUrl(raw);
  if (!decoded || /^(javascript:|#)/i.test(decoded)) return undefined;
  if (/^mailto:/i.test(decoded)) return decoded;
  try {
    return new URL(decoded, baseUrl).toString();
  } catch {
    return undefined;
  }
}

function isJobClosedText(value: string | null | undefined): boolean {
  return /(job closed|already been filled|has been filled|filled \("|no longer accepting applications|not currently accepting applications|position (has been )?filled|jobbet .*tillsatt|jobbet .*tillsatts|tjänsten är tillsatt|tjänsten har tillsatts|tillsatts|tillsatt|ansökning(en)? (är )?stängd|tar inte emot ansökningar|sista ansökningsdag har passerat|annonsen är stängd|jobbannonsen är inte längre tillgänglig|annonsen är inte längre tillgänglig|positionen är inte längre|sidan kunde inte hittas|sidan har tagits bort|annonsen kunde inte hittas|page not found|job not found)/i.test(value ?? '');
}

async function extractEmbeddedApplicationInfo(page: Page): Promise<EmbeddedApplicationInfo> {
  const baseUrl = page.url();
  const visibleText = await page.locator('body').innerText({ timeout: 2500 }).catch(() => '');
  const html = await page.content().catch(() => '');
  const haystack = `${visibleText}\n${html}`;
  const closed = isJobClosedText(haystack);

  const patterns = [
    /"application_url"\s*:\s*"([^"]+)"/i,
    /\\"application_url\\"\s*:\s*\\"([^\\"]+)/i,
    /"apply_url"\s*:\s*"([^"]+)"/i,
    /\\"apply_url\\"\s*:\s*\\"([^\\"]+)/i,
    /"applicationUrl"\s*:\s*"([^"]+)"/i,
    /\\"applicationUrl\\"\s*:\s*\\"([^\\"]+)/i,
    /"applyUrl"\s*:\s*"([^"]+)"/i,
    /\\"applyUrl\\"\s*:\s*\\"([^\\"]+)/i,
  ];

  const candidates: { url: string; score: number }[] = [];
  for (const pattern of patterns) {
    for (const match of haystack.matchAll(new RegExp(pattern.source, `${pattern.flags.includes('i') ? 'i' : ''}g`))) {
      const url = absolutizeUrl(match[1], baseUrl);
      if (!url) continue;
      const lower = url.toLowerCase();
      let score = 100;
      if (/apply|application|candidate|jobs?|career|talkpu\.sh|teamtailor|workday|greenhouse|lever|smartrecruiters|mailto:/.test(lower)) score += 80;
      if (/post-a-job|products|companies|articles|login|signup|facebook|linkedin|google/.test(lower)) score -= 120;
      if (lower === baseUrl.toLowerCase()) score -= 60;
      candidates.push({ url, score });
    }
  }

  const best = candidates.sort((a, b) => b.score - a.score)[0];
  return {
    applicationUrl: best?.score > 0 ? best.url : undefined,
    closed,
    reason: closed ? 'job_closed' : best ? 'embedded_application_url' : undefined,
  };
}

function healthForApplyUrl(item: QueueItem): BrowserHealth | null {
  const provider = providerForUrl(item.applyUrl);
  return item.browserHealth?.find((h) => h.provider === provider) ?? null;
}

function pageRoots(page: Page): (Page | Frame)[] {
  return [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
}


async function extractFieldCandidates(
  root: Page | Frame,
): Promise<{ handles: ElementHandle[]; metas: ({ type: string; label: string; options?: string[]; required?: boolean } | null)[] }> {
  const handles = await root.$$('input, textarea, select, [contenteditable="true"]');
  // String.raw is essential here: a normal template literal turns regex escapes
  // such as \s and \b into different characters before Playwright evaluates the
  // script in the page. That made this evaluator throw and every real form look
  // like it contained zero fields.
  const metas = await root.evaluate(String.raw`(() => {
    const elements = Array.from(document.querySelectorAll('input, textarea, select, [contenteditable="true"]'));
    const text = (node) => (node && node.textContent ? node.textContent.replace(/\s+/g, ' ').trim() : '');
    return elements.map((el) => {
      const e = el;
      const tag = e.tagName.toLowerCase();
      const type = tag === 'select'
        ? 'select'
        : tag === 'textarea'
          ? 'textarea'
          : e.getAttribute('contenteditable') === 'true'
            ? 'textarea'
            : (e.type || 'text');
      const style = window.getComputedStyle(e);
      const rect = e.getBoundingClientRect();
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      // File upload widgets are often hidden behind custom dropzones (Recman,
      // Workday, Teamtailor). Keep hidden file inputs so uploadCv() can attach
      // the CV directly; hide/visibility only disqualifies ordinary fields.
      if (type !== 'file' && !visible) return null;
      if (['hidden', 'submit', 'button', 'image', 'reset'].includes(type)) return null;
      const labelledBy = (e.getAttribute('aria-labelledby') || '')
        .split(/\s+/)
        .map((id) => text(document.getElementById(id)))
        .filter(Boolean)
        .join(' ');
      const idLabel = e.id ? text(document.querySelector('label[for="' + CSS.escape(e.id) + '"]')) : '';
      const parentText = text(e.closest('label') || e.closest('[data-testid], .field, .form-group, .form-field, .form-row, .row, p, div'));
      const placeholder = e.getAttribute('placeholder') || '';
      const placeholderLooksLikeExample = /(@|https?:\/\/|\b\d{2,}[-\s]?\d{2,}|\bxxx+\b|example|exempel)/i.test(placeholder);
      const label =
        labelledBy ||
        e.getAttribute('aria-label') ||
        e.getAttribute('title') ||
        (/^(off|on)$/i.test(e.getAttribute('autocomplete') || '') ? '' : e.getAttribute('autocomplete')) ||
        (e.labels && e.labels[0]?.textContent?.trim()) ||
        idLabel ||
        parentText.slice(0, 180) ||
        (placeholderLooksLikeExample ? '' : placeholder) ||
        e.getAttribute('name') ||
        e.id ||
        '';
      const meaningfulLabel = label.replace(/[\s:._-]+/g, '').trim();
      if ((type === 'checkbox' || type === 'radio') && !e.required && !e.getAttribute('aria-required') && meaningfulLabel.length < 4) return null;
      if ((type === 'checkbox' || type === 'radio') && /chakra-switch__input|cookie|cookies/i.test([e.className || '', label].join(' ')) && !/villkor|integritet|privacy|gdpr|samtycke|consent|terms/i.test(label)) return null;
      const options =
        tag === 'select'
          ? Array.from(e.options).map((o) => o.text || o.value).filter(Boolean)
          : undefined;
      const required = e.required || e.getAttribute('aria-required') === 'true' || label.includes('*');
      return { type, label, options, required };
    });
  })()`) as ({ type: string; label: string; options?: string[]; required?: boolean } | null)[];
  return { handles, metas };
}

export async function extractFields(
  page: Page,
): Promise<{ fields: RawField[]; handles: ElementHandle[]; fileHandles: ElementHandle[] }> {
  const fields: RawField[] = [];
  const kept: ElementHandle[] = [];
  const fileHandles: ElementHandle[] = [];

  for (const root of pageRoots(page)) {
    const { handles, metas } = await extractFieldCandidates(root).catch(() => ({ handles: [], metas: [] }));
    for (let i = 0; i < handles.length; i++) {
      const h = handles[i];
      const meta = metas[i];
      if (!meta) continue;
      // Save-job / job-alert widgets are NOT the application form. easyapply pages
      // put a "Spara jobb"/"bevaka" email-signup next to the ad; filling + submitting
      // it looked like an application ("Fyllde 3 av 3 — Spara jobb …") but only
      // subscribed to alerts. Never treat those fields as apply fields.
      if (/spara jobb|bevaka (jobb|annons)|jobbevakning|jobbagent|job ?alert|prenumerera|subscribe|nyhetsbrev|newsletter/i.test(meta.label)) {
        continue;
      }
      if (meta.type === 'file') {
        const label = meta.label.toLowerCase();
        const looksCv = !label || /cv|resume|résumé|curriculum|attachment|bifoga|ladda upp|upload/.test(label);
        const looksNonCv = /photo|foto|bild|image|video|motivation|cover letter|personligt brev|letter/.test(label);
        if (looksCv && !looksNonCv) fileHandles.push(h);
        continue;
      } // CV upload, handled separately
      if (!meta.required && /^(andra svar|other answer|other response)$/i.test(meta.label.trim())) {
        continue;
      }
      fields.push({ name: `field_${kept.length}`, label: meta.label, type: meta.type, options: meta.options, required: meta.required });
      kept.push(h);
    }

    // Google Forms and many React ATS widgets expose choices through ARIA rather
    // than native inputs. Treat each group as one field so the mapper sees the
    // actual question and options, and fill() can click the selected option.
    const customGroups = await root.$$('[role="radiogroup"], [role="list"]');
    if (customGroups.length > 0) {
      // String evaluator for the same reason as extractFieldCandidates — with the
      // extra twist that tsx/esbuild wraps inner helper arrows in a __name(...)
      // call that doesn't exist inside the page, so a serialized closure throws
      // and .catch() silently dropped every group. querySelectorAll returns the
      // same document order as $$ above, so metas[i] belongs to customGroups[i].
      const groupMetas = await root.evaluate(String.raw`(() => {
        const text = (element) => (element && element.textContent ? element.textContent.replace(/\s+/g, ' ').trim() : '');
        const visible = (element) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
        return Array.from(document.querySelectorAll('[role="radiogroup"], [role="list"]')).map((node) => {
          const controls = Array.from(node.querySelectorAll('[role="radio"], [role="checkbox"]')).filter(visible);
          if (!controls.length) return null;
          const roles = new Set(controls.map((control) => control.getAttribute('role')));
          if (roles.size !== 1) return null;
          const container = node.closest('[role="listitem"], fieldset, .field, .form-group, .form-field, .form-row') || node.parentElement;
          const labelledBy = (node.getAttribute('aria-labelledby') || '')
            .split(/\s+/).map((id) => text(document.getElementById(id))).filter(Boolean).join(' ');
          const question = labelledBy
            || text(container ? container.querySelector('.M7eMe, legend, [role="heading"], .question, .label') : null)
            || text(container).replace(text(node), '').replace(/Obligatorisk|Required/gi, '').trim();
          const options = controls.map((control) =>
            control.getAttribute('aria-label')
            || control.getAttribute('data-value')
            || text(control.closest('label, [role="listitem"], div')),
          ).map((value) => value.replace(/\s+/g, ' ').trim()).filter(Boolean);
          const required = node.getAttribute('aria-required') === 'true'
            || (container ? container.getAttribute('aria-required') === 'true' : false)
            || /\*|Obligatorisk|Required/i.test(text(container));
          return {
            type: roles.has('radio') ? 'custom_radio' : 'custom_checkbox',
            label: question || options.join(' / '),
            options,
            required: Boolean(required),
          };
        });
      })()`).catch(() => null) as ({ type: string; label: string; options: string[]; required: boolean } | null)[] | null;
      for (let i = 0; i < customGroups.length; i++) {
        const meta = groupMetas?.[i];
        if (!meta || !meta.options.length) continue;
        fields.push({ name: `field_${kept.length}`, ...meta });
        kept.push(customGroups[i]);
      }
    }
  }
  return { fields, handles: kept, fileHandles };
}

export async function classifyPage(page: Page): Promise<PageClassification> {
  const url = page.url();
  const title = await page.title().catch(() => '');
  let body = '';
  try { body = await page.locator('body').innerText({ timeout: 3000 }); } catch { /* ignore */ }
  const haystack = `${url} ${title} ${body.slice(0, 4000)}`.toLowerCase();
  const provider =
    /teamtailor/.test(haystack) ? 'Teamtailor' :
      /workday|myworkdayjobs/.test(haystack) ? 'Workday' :
        /greenhouse/.test(haystack) ? 'Greenhouse' :
          /lever\.co|jobs\.lever/.test(haystack) ? 'Lever' :
            /ashbyhq|ashby/.test(haystack) ? 'Ashby' :
              /smartrecruiters/.test(haystack) ? 'SmartRecruiters' :
                /arbetsformedlingen|platsbanken|jobtech/.test(haystack) ? 'Platsbanken' :
                  'Generic';

  const hasCaptcha = (await page
    .locator('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha, [data-sitekey], text=/captcha|robot/i')
    .count()
    .catch(() => 0)) > 0;
  const hasPassword = (await Promise.all(pageRoots(page).map((root) =>
    root.locator('input[type=password]:visible').count().catch(() => 0),
  ))).some((count) => count > 0);
  const fillableCount = (await Promise.all(pageRoots(page).map((root) =>
    root.locator('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]').count().catch(() => 0),
  ))).reduce((sum, count) => sum + count, 0);
  const looksConfirmed = /(tack för din ansökan|ansökan (har )?(skickats|mottagits|registrerats|tagits emot)|thank you for (your )?appl|application (was )?(received|submitted|sent|complete)|your application has been)/i.test(`${url} ${title} ${body}`);

  const blockers: string[] = [];
  if (hasCaptcha) blockers.push('captcha');
  if (hasPassword) blockers.push('login');

  let pageKind: PageClassification['pageKind'] = 'unknown';
  if (looksConfirmed) pageKind = 'confirmation';
  else if (hasCaptcha) pageKind = 'captcha';
  else if (hasPassword) pageKind = 'login';
  else if (fillableCount > 0) pageKind = 'form';
  else if (/ansök|apply|application|career|jobb|job/.test(haystack)) pageKind = 'external_listing';

  return { provider, pageKind, blockers };
}

async function acceptConsent(page: Page): Promise<void> {
  for (const root of pageRoots(page)) {
    for (const t of ['Godkänn alla', 'Acceptera alla', 'Godkänn', 'Acceptera', 'Accept all', 'Allow all', 'Tillåt alla']) {
      const b = root.locator(`button:has-text("${t}")`).first();
      if (await b.count().catch(() => 0)) {
        await b.click({ timeout: 4000 }).catch(() => {});
        return;
      }
    }
  }
}

function includesAny(value: string, needles: string[]): boolean {
  const v = value.toLowerCase().replace(/\s+/g, ' ').trim();
  return needles.some((needle) => v.includes(needle));
}

function actionScore(meta: { label: string; href?: string | null }, labels: string[]): number {
  const haystack = `${meta.label} ${meta.href ?? ''}`.toLowerCase().replace(/\s+/g, ' ').trim();
  let score = 0;
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i].toLowerCase();
    if (haystack === label) score += 100 - i;
    else if (haystack.startsWith(label)) score += 70 - i;
    else if (haystack.includes(label)) score += 35 - i;
  }
  if (/manual|manually|without|e-?mail|email|e-post|cv|resume|register|registrera|skapa konto|create account|candidate account|ansök med/.test(haystack)) {
    score += 80;
  }
  if (/linkedin|google|facebook|apple|indeed|oauth|social|sso|single sign/.test(haystack)) {
    score -= 120;
  }
  if (/x\.com\/intent|twitter\.com\/intent|facebook\.com\/sharer|linkedin\.com\/share|share=|\bdel(a|ning)?\b|\bshare\b/.test(haystack)) {
    score -= 1000;
  }
  if (/cancel|avbryt|back|tillbaka|withdraw|unsubscribe/.test(haystack)) score -= 200;
  return score;
}

async function findAction(page: Page, labels: string[]): Promise<ElementHandle | null> {
  let best: { handle: ElementHandle; score: number } | null = null;
  for (const root of pageRoots(page)) {
    const candidates = await root.$$('button, a, input[type=submit], input[type=button], input[type=image], [role=button]');
    for (const h of candidates) {
      const meta = await h.evaluate((el) => {
        const e = el as HTMLElement;
        const style = window.getComputedStyle(e);
        const input = e as HTMLInputElement;
        const label = [
          e.innerText,
          e.textContent,
          e.getAttribute('aria-label'),
          e.getAttribute('title'),
          input.value,
        ].filter(Boolean).join(' ');
        const href = (e as HTMLAnchorElement).href || e.getAttribute('href');
        const rect = e.getBoundingClientRect();
        const disabled = input.disabled || e.getAttribute('aria-disabled') === 'true';
        const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const top = document.elementFromPoint(cx, cy);
        const occluded = Boolean(top && top !== e && !e.contains(top) && !top.contains(e));
        return { label, href, disabled, visible, occluded };
      }).catch(() => null);
      if (!meta || meta.disabled || !meta.visible || meta.occluded) continue;
      // Never treat save-job / job-alert / newsletter buttons as apply actions —
      // "Spara"-widget clicks masqueraded as submits on easyapply pages.
      if (/spara jobb|bevaka|jobbevakning|jobbagent|job ?alert|prenumerera|subscribe|nyhetsbrev|newsletter/i.test(meta.label)) continue;
      if (/x\.com\/intent|twitter\.com\/intent|facebook\.com\/sharer|linkedin\.com\/share|share=|\bdel(a|ning)?\b|\bshare\b/i.test(`${meta.label} ${meta.href ?? ''}`)) continue;
      if (!includesAny(`${meta.label} ${meta.href ?? ''}`, labels)) continue;
      const score = actionScore(meta, labels);
      if (!best || score > best.score) best = { handle: h, score };
    }
  }
  return best?.handle ?? null;
}

async function hasAction(page: Page, labels: string[]): Promise<boolean> {
  const h = await findAction(page, labels);
  return Boolean(h);
}

async function hasSubmitCandidate(page: Page): Promise<boolean> {
  if (await hasAction(page, SUBMIT_ACTIONS)) return true;
  const counts = await Promise.all(pageRoots(page).map((root) =>
    root.locator('form button[type=submit], form input[type=submit], button[type=submit], input[type=submit]').count().catch(() => 0),
  ));
  return counts.some((count) => count > 0);
}

async function countFillableFields(page: Page): Promise<number> {
  const counts = await Promise.all(pageRoots(page).map((root) =>
    root.locator('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]').count().catch(() => 0),
  ));
  return counts.reduce((sum, count) => sum + count, 0);
}

async function waitForAnyFormField(page: Page, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let pass = 0;
  while (Date.now() < deadline) {
    if (await countFillableFields(page) > 0) return true;
    // Nudge lazy SPA renders (Teamtailor et al) — some portals only mount the form
    // once it scrolls into view. Alternate bottom/top.
    await page
      .evaluate((down) => window.scrollTo(0, down ? document.body.scrollHeight : 0), pass % 2 === 0)
      .catch(() => {});
    pass++;
    await page.waitForTimeout(600);
  }
  return false;
}

/** Download the user's CV from the app and upload it to every file input. */
async function fetchCvFile(jobKey: string): Promise<{ filename: string; mime: string; buf: Buffer } | null> {
  const res = await fetch(`${APP_URL}/api/worker/cv?jobKey=${encodeURIComponent(jobKey)}`, {
    headers: { Authorization: `Bearer ${WORKER_SECRET}` },
  });
  if (!res.ok) {
    console.log(`[job ${jobKey}] no CV available (${res.status}).`);
    return null;
  }
  const filename = (res.headers.get('x-filename') || 'CV.pdf').replace(/[^\w.-]+/g, '_');
  const mime = res.headers.get('content-type') || 'application/pdf';
  const buf = Buffer.from(await res.arrayBuffer());
  return { filename, mime, buf };
}

async function prepareCvForBrowserAgent(jobKey: string): Promise<{ path: string; filename: string } | null> {
  const cv = await fetchCvFile(jobKey);
  if (!cv) return null;
  const safeName = cv.filename.replace(/[^\w.-]+/g, '_') || 'CV.pdf';
  const tmp = path.join(os.tmpdir(), `nexus-stagehand-cv-${jobKey}-${Date.now()}-${safeName}`);
  fs.writeFileSync(tmp, cv.buf);
  return { path: tmp, filename: safeName };
}

/**
 * Bulletproof CV upload: attach → VERIFY → fall back → verify again.
 * "Uploaded" only counts when the browser can PROVE the file is attached
 * (input.files populated, or the filename visible in the DOM). Three layers:
 *   1. setInputFiles on the detected handles.
 *   2. Fresh sweep of ALL file inputs (incl. hidden ones behind custom widgets).
 *   3. Click an upload/attach button and feed the native file chooser.
 */
async function uploadCv(jobKey: string, fileHandles: ElementHandle[], page?: Page): Promise<number> {
  if (fileHandles.length === 0 && !page) return 0;
  const cv = await fetchCvFile(jobKey);
  if (!cv) return 0;
  const tmp = path.join(os.tmpdir(), `nexus-cv-${Date.now()}-${cv.filename}`);
  fs.writeFileSync(tmp, cv.buf);

  const verifyAttached = async (root: Page | Frame): Promise<boolean> => root.evaluate((fname) => {
    const inputs = Array.from(document.querySelectorAll('input[type=file]')) as HTMLInputElement[];
    if (inputs.some((i) => i.files && i.files.length > 0)) return true;
    // Custom widgets clear the input after grabbing the file — accept the visible
    // filename (or an uploaded/attached marker next to a file area) as proof.
    const base = fname.replace(/\.[a-z0-9]+$/i, '').slice(0, 18);
    const text = document.body?.innerText || '';
    return text.includes(base) || /uppladdad|bifogad|har laddats upp|uploaded successfully|file attached/i.test(text);
  }, cv.filename).catch(() => false);

  let uploaded = 0;
  try {
    // Layer 1: the handles we already detected.
    for (const h of fileHandles) {
      try {
        await h.setInputFiles(tmp);
        uploaded++;
      } catch { /* try the fresh sweep below */ }
    }
    // Layer 2: nothing verified yet → fresh sweep of every file input on every root
    // (custom widgets hide theirs; setInputFiles works on hidden inputs too).
    if (page && uploaded > 0) await page.waitForTimeout(1200);
    if (page && !(await Promise.all(pageRoots(page).map(verifyAttached))).some(Boolean)) {
      for (const root of pageRoots(page)) {
        const fresh = await root.$$('input[type=file]').catch(() => [] as ElementHandle[]);
        for (const h of fresh) {
          try {
            await h.setInputFiles(tmp);
            uploaded++;
          } catch { /* keep trying remaining inputs */ }
        }
      }
      await page.waitForTimeout(1200);
      // Layer 3: still no proof → click an upload/attach control and feed the
      // native file chooser (drag-drop-only zones usually open one on click).
      if (!(await Promise.all(pageRoots(page).map(verifyAttached))).some(Boolean)) {
        const trigger = await findAction(page, ['ladda upp', 'bifoga', 'välj fil', 'upload', 'attach', 'browse', 'choose file', 'add file', 'lägg till fil']);
        if (trigger) {
          const chooser = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
          await trigger.click({ timeout: 5000 }).catch(() => {});
          const fc = await chooser;
          if (fc) {
            await fc.setFiles(tmp).catch(() => {});
            uploaded++;
            await page.waitForTimeout(1500);
          }
        }
      }
    }
    // Final truth: only report what the page can prove.
    if (page) {
      const proven = (await Promise.all(pageRoots(page).map(verifyAttached))).some(Boolean);
      if (!proven) {
        console.log(`[job ${jobKey}] CV attach not verifiable on page — reporting 0 so the required-CV gate holds.`);
        return 0;
      }
    }
  } finally {
    fs.unlinkSync(tmp);
  }
  return uploaded;
}

async function stabilizeAfterCvUpload(page: Page): Promise<{ radioChecked: number; nextReady: boolean }> {
  let radioChecked = 0;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    await acceptConsent(page).catch(() => {});
    for (const root of pageRoots(page)) {
      radioChecked += await checkAutonomousRadios(root).catch(() => 0);
    }
    const next = await findAction(page, NEXT_ACTIONS);
    if (next) return { radioChecked, nextReady: true };
    const stillUploading = await page.evaluate(() => {
      const body = document.body?.innerText || '';
      const disabledNext = Array.from(document.querySelectorAll('button'))
        .some((button) => /nästa|next|continue|fortsätt/i.test(button.textContent || '') && (button as HTMLButtonElement).disabled);
      return /\b\d{1,3}%\b|laddar|uploading|tolkar|parsing/i.test(body) || disabledNext;
    }).catch(() => false);
    if (!stillUploading) break;
    await page.waitForTimeout(1500);
  }
  return { radioChecked, nextReady: Boolean(await findAction(page, NEXT_ACTIONS)) };
}

async function fill(handles: ElementHandle[], fields: RawField[], answers: FieldAnswer[]) {
  const filled: FilledField[] = [];
  const missing: MissingField[] = [];
  const byName = new Map(answers.map((a) => [a.name, a]));
  for (const field of fields) {
    const a = byName.get(field.name);
    const label = field.label || field.name;
    if (!a?.value) {
      if (field.required) missing.push({ label, name: field.name, reason: a?.reason || 'missing_answer', required: true });
      continue;
    }
    const idx = Number(a.name.replace('field_', ''));
    const h = handles[idx];
    if (!h) {
      if (field.required) missing.push({ label, name: field.name, reason: 'field_handle_missing', required: true });
      continue;
    }
    try {
      // Bring it into view first — fixes "element not interactable / obscured".
      await h.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
      const tag = await h.evaluate((el) => (el as HTMLElement).tagName.toLowerCase());
      if (field.type === 'custom_radio' || field.type === 'custom_checkbox') {
        const selected = await h.evaluate((groupNode, data) => {
          const group = groupNode as Element;
          const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
          const text = (element: Element | null) => element?.textContent?.replace(/\s+/g, ' ').trim() || '';
          const wanted = norm(data.answer);
          const controls = Array.from(group.querySelectorAll(
            data.type === 'custom_radio' ? '[role="radio"]' : '[role="checkbox"]',
          ));
          const options = controls.map((control) => ({
            control: control as HTMLElement,
            label: norm(control.getAttribute('aria-label') || control.getAttribute('data-value') || text(control.closest('label, [role="listitem"], div'))),
          }));
          const targets = data.type === 'custom_checkbox'
            ? wanted.split(/[,;|]/).map((value) => value.trim()).filter(Boolean)
            : [wanted];
          let clicked = 0;
          for (const target of targets) {
            const match = options.find((option) => option.label === target)
              || options.find((option) => option.label.includes(target) || target.includes(option.label))
              || (/^(true|yes|ja|1)$/.test(target) ? options.find((option) => /^(ja|yes)$/.test(option.label)) : undefined)
              || (/^(false|no|nej|0)$/.test(target) ? options.find((option) => /^(nej|no)$/.test(option.label)) : undefined);
            if (!match) continue;
            if (match.control.getAttribute('aria-checked') !== 'true') match.control.click();
            clicked++;
            if (data.type === 'custom_radio') break;
          }
          return clicked > 0;
        }, { answer: a.value, type: field.type }).catch(() => false);
        if (!selected) throw new Error('custom_choice_failed');
      } else if (tag === 'select') {
        let selected = false;
        await h.selectOption({ label: a.value }).then(() => { selected = true; }).catch(() => {});
        if (!selected) await h.selectOption(a.value).then(() => { selected = true; }).catch(() => {});
        if (!selected) {
          selected = await h.evaluate((el, value) => {
            const select = el as HTMLSelectElement;
            const norm = (v: string) => v.toLowerCase().replace(/\s+/g, ' ').trim();
            const wanted = norm(value);
            const option = Array.from(select.options).find((o) => {
              const haystack = norm(`${o.text} ${o.value}`);
              return Boolean(o.value) && (haystack === wanted || haystack.includes(wanted) || wanted.includes(haystack));
            });
            if (!option) return false;
            select.value = option.value;
            select.dispatchEvent(new Event('input', { bubbles: true }));
            select.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }, a.value).catch(() => false);
        }
        if (!selected) throw new Error('select_failed');
      } else {
        const type = await h.evaluate((el) => (el as HTMLInputElement).type);
        if (type === 'checkbox' || type === 'radio') {
          if (a.value && a.value.toLowerCase() !== 'false' && a.value !== '0') await h.check({ timeout: 4000 }).catch(() => {});
        } else {
          // fill() clears+types; fall back to human-paced typing for custom inputs.
          await h.fill(a.value, { timeout: 4000 }).catch(async () => {
            await humanType(h, a.value).catch(async () => {
              await h.evaluate((el, value) => {
                const target = el as HTMLInputElement | HTMLTextAreaElement;
                if ((el as HTMLElement).getAttribute('contenteditable') === 'true') {
                  (el as HTMLElement).textContent = value;
                } else {
                  target.value = value;
                }
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              }, a.value);
            });
          });
        }
      }
      filled.push({ label, value: a.value });
    } catch {
      if (field.required) missing.push({ label, name: field.name, reason: 'fill_failed', required: true });
    }
  }
  return { filled, missing };
}

const NEXT_ACTIONS = ['next', 'continue', 'fortsätt', 'nästa', 'proceed', 'save and continue', 'spara och fortsätt', 'vidare'];
const INITIAL_APPLY_ACTIONS = [
  'apply now',
  'apply for this job',
  'apply to this job',
  'apply',
  'application',
  'ansök nu',
  'ansök här',
  'ansök till tjänsten',
  'sök tjänsten',
  'ansök',
  'start application',
  'starta ansökan',
  'börja ansökan',
  'skicka ansökan',
  'submit cv',
  'send cv',
  'ladda upp cv',
];
const LOGIN_ACTIONS = [
  'log in', 'login', 'sign in', 'continue', 'fortsätt', 'nästa', 'logga in', 'signa in',
  'continue with email', 'fortsätt med e-post', 'e-post', 'email', 'mail', 'use email',
];
const CREATE_ACCOUNT_ACTIONS = [
  'create account', 'sign up', 'register', 'registrera', 'skapa konto', 'create profile',
  'new account', 'nytt konto', 'continue', 'fortsätt', 'nästa', 'continue with email',
  'fortsätt med e-post', 'use email', 'email', 'e-post',
];
const CREATE_ACCOUNT_LINKS = [
  'create account', 'sign up', 'register', 'registrera', 'skapa konto', 'skapa profil',
  'new account', 'nytt konto', 'don’t have an account', "don't have an account",
  'no account', 'inget konto', 'har inget konto', 'ny kandidat', 'create candidate profile',
  'fortsätt med e-post', 'continue with email', 'use email', 'email',
];
const SUBMIT_ACTIONS = [
  'submit application',
  'submit',
  'send application',
  'send',
  'skicka ansökan',
  'skicka in ansökan',
  'skicka in',
  'skicka',
  'slutför ansökan',
  'slutför',
  'lämna in ansökan',
  'lämna in',
  'ansök',
  'finish',
  'complete application',
];

async function clickAction(page: Page, labels: string[]): Promise<boolean> {
  const h = await findAction(page, labels);
  if (!h) return false;
  await h.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
  await h.click({ timeout: 8000 }).catch(async () => {
    await h.evaluate((el) => (el as HTMLElement).click()).catch(() => {});
  });
  return true;
}

async function bodyText(page: Page): Promise<string> {
  return page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
}

async function fillVisible(root: Page | Frame, selectors: string[], value: string, options?: { all?: boolean }): Promise<number> {
  if (!value) return 0;
  let filled = 0;
  for (const selector of selectors) {
    const loc = root.locator(selector);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const field = loc.nth(i);
      const usable = await field.evaluate((el) => {
        const e = el as HTMLInputElement | HTMLTextAreaElement;
        const style = window.getComputedStyle(e);
        const rect = e.getBoundingClientRect();
        return !e.disabled && rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      }).catch(() => false);
      if (!usable) continue;
      await field.fill(value, { timeout: 4000 }).catch(async () => {
        await field.click({ timeout: 3000 }).catch(() => {});
        await field.type(value, { delay: 55 }).catch(async () => {
          await field.evaluate((el, v) => {
            (el as HTMLInputElement | HTMLTextAreaElement).value = v;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }, value);
        });
      });
      filled++;
      if (!options?.all) return filled;
    }
  }
  return filled;
}

async function fillVisibleEverywhere(page: Page, selectors: string[], value: string, options?: { all?: boolean }): Promise<number> {
  let filled = 0;
  for (const root of pageRoots(page)) {
    const count = await fillVisible(root, selectors, value, options);
    filled += count;
    if (count > 0 && !options?.all) return filled;
  }
  return filled;
}

async function fillAuthBySemanticLabel(page: Page, args: {
  email: string;
  password: string;
  phone: string;
  fullName: string;
  firstName: string;
  lastName: string;
}): Promise<number> {
  const all = await Promise.all(pageRoots(page).map((root) => root.evaluate((data) => {
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const labelFor = (el: Element) => {
      const e = el as HTMLInputElement;
      return [
        e.getAttribute('aria-label') || '',
        e.getAttribute('placeholder') || '',
        e.getAttribute('autocomplete') || '',
        e.getAttribute('name') || '',
        e.id || '',
        e.id ? text(document.querySelector('label[for="' + CSS.escape(e.id) + '"]')) : '',
        text(e.closest('label')),
        text(e.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
      ].filter(Boolean).join(' ').toLowerCase();
    };
    const setValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      if (!value || String(el.value || '').trim()) return false;
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };
    let filled = 0;
    for (const el of Array.from(document.querySelectorAll('input, textarea')) as Array<HTMLInputElement | HTMLTextAreaElement>) {
      if (!visible(el) || el.disabled) continue;
      const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'checkbox', 'radio'].includes(type)) continue;
      const label = labelFor(el);
      if (type === 'email' || /e-?post|email|mail/.test(label)) {
        if (setValue(el, data.email)) filled++;
      } else if (type === 'password' || /lösenord|losenord|password/.test(label)) {
        if (setValue(el, data.password)) filled++;
      } else if (/förnamn|fornamn|first name|given-name|given name/.test(label)) {
        if (setValue(el, data.firstName)) filled++;
      } else if (/efternamn|last name|family-name|family name|surname/.test(label)) {
        if (setValue(el, data.lastName)) filled++;
      } else if (/full.?name|namn|name/.test(label)) {
        if (setValue(el, data.fullName)) filled++;
      } else if (type === 'tel' || /telefon|\bmobil|phone|mobile|\btel\b|contact number|mobilnummer/.test(label)) {
        if (setValue(el, data.phone)) filled++;
      }
    }
    return filled;
  }, args).catch(() => 0)));
  return all.reduce((sum, count) => sum + count, 0);
}

async function visiblePasswordCount(page: Page): Promise<number> {
  const counts = await Promise.all(pageRoots(page).map((root) =>
    root.locator('input[type=password]:visible').count().catch(() => 0),
  ));
  return counts.reduce((sum, count) => sum + count, 0);
}

async function visibleAuthFieldSnapshot(page: Page): Promise<{ email: number; password: number; total: number }> {
  const snapshots = await Promise.all(pageRoots(page).map((root) =>
    root.evaluate(() => {
      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      let email = 0;
      let password = 0;
      let total = 0;
      for (const el of Array.from(document.querySelectorAll('input, textarea')) as Array<HTMLInputElement | HTMLTextAreaElement>) {
        if (!visible(el) || el.disabled) continue;
        const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
        if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'checkbox', 'radio'].includes(type)) continue;
        total++;
        const label = [
          el.getAttribute('aria-label') || '',
          el.getAttribute('placeholder') || '',
          el.getAttribute('name') || '',
          el.id || '',
          el.getAttribute('autocomplete') || '',
        ].join(' ').toLowerCase();
        if (type === 'email' || /e-?post|email|mail/.test(label)) email++;
        if (type === 'password' || /lösenord|losenord|password/.test(label)) password++;
      }
      return { email, password, total };
    }).catch(() => ({ email: 0, password: 0, total: 0 })),
  ));
  return snapshots.reduce((sum, item) => ({
    email: sum.email + item.email,
    password: sum.password + item.password,
    total: sum.total + item.total,
  }), { email: 0, password: 0, total: 0 });
}

async function looksLikeCreateAccountForm(page: Page): Promise<boolean> {
  if ((await visiblePasswordCount(page)) >= 2) return true;
  const counts = await Promise.all(pageRoots(page).map((root) =>
    root.locator('button, a, input[type=submit], input[type=button], [role=button]').evaluateAll((nodes) =>
      nodes.filter((node) => {
        const el = node as HTMLElement;
        const input = node as HTMLInputElement;
        const label = [
          el.innerText,
          el.textContent,
          el.getAttribute('aria-label'),
          el.getAttribute('title'),
          input.value,
        ].filter(Boolean).join(' ').toLowerCase();
        return /create account|sign up|register|registrera|skapa konto|skapa profil|new account|nytt konto/.test(label);
      }).length,
    ).catch(() => 0),
  ));
  return counts.some((count) => count > 0);
}

async function fillRemainingAuthFields(page: Page, args: { email: string; fullName: string; phone: string }): Promise<number> {
  let filled = 0;
  let genericText = 0;
  for (const root of pageRoots(page)) {
    const fields = await root.$$('input, textarea');
    for (const field of fields) {
      const meta = await field.evaluate((el) => {
        const e = el as HTMLInputElement | HTMLTextAreaElement;
        const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
        const rect = e.getBoundingClientRect();
        const style = window.getComputedStyle(e);
        const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        const idLabel = e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '';
        const label = [
          e.getAttribute('aria-label') || '',
          e.getAttribute('placeholder') || '',
          e.getAttribute('name') || '',
          e.id || '',
          idLabel,
          text(e.closest('label')),
          text(e.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
        ].filter(Boolean).join(' ').toLowerCase();
        return {
          visible,
          disabled: e.disabled,
          type: ((e as HTMLInputElement).type || e.tagName).toLowerCase(),
          value: String(e.value || '').trim(),
          required: e.required || e.getAttribute('aria-required') === 'true',
          checked: (e as HTMLInputElement).checked === true,
          label,
        };
      }).catch(() => null);
      if (!meta || !meta.visible || meta.disabled) continue;
      if (meta.type === 'checkbox') {
        const required = meta.required || /villkor|terms|privacy|integritet|gdpr|samtycke|consent/.test(meta.label);
        const marketing = /newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/.test(meta.label);
        if (required && !marketing && !meta.checked) {
          await field.check({ timeout: 3000 }).catch(async () => {
            await field.evaluate((el) => {
              (el as HTMLInputElement).checked = true;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }).catch(() => {});
          });
          filled++;
        }
        continue;
      }
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'radio', 'password'].includes(meta.type)) continue;
      if (meta.value || !meta.required) continue;
      const value = /e-?post|email|mail/.test(meta.label)
        ? args.email
        : /telefon|\bmobil|phone|mobile|\btel\b|contact number|mobilnummer/.test(meta.label)
          ? args.phone
        : /namn|name/.test(meta.label)
          ? args.fullName
          : genericText++ === 0
            ? args.fullName
            : args.email;
      await field.fill(value, { timeout: 3000 }).catch(async () => {
        await field.evaluate((el, v) => {
          (el as HTMLInputElement | HTMLTextAreaElement).value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }, value).catch(() => {});
      });
      filled++;
    }
  }
  return filled;
}

async function forceFillRequiredAuthDom(page: Page, args: { email: string; fullName: string; phone: string }): Promise<number> {
  const all = await Promise.all(pageRoots(page).map((root) => root.evaluate((data) => {
    let filled = 0;
    let textIndex = 0;
    const fire = (el: Element) => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    for (const node of Array.from(document.querySelectorAll('input, textarea'))) {
      const el = node as HTMLInputElement | HTMLTextAreaElement;
      const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'radio', 'password'].includes(type)) continue;
      if (type === 'checkbox') {
        const box = el as HTMLInputElement;
        if ((box.required || box.getAttribute('aria-required') === 'true') && !box.checked) {
          box.checked = true;
          fire(box);
          filled++;
        }
        continue;
      }
      if (!(el.required || el.getAttribute('aria-required') === 'true') || String(el.value || '').trim()) continue;
      const label = [
        el.getAttribute('aria-label') || '',
        el.getAttribute('placeholder') || '',
        el.getAttribute('name') || '',
        el.id || '',
        el.getAttribute('autocomplete') || '',
      ].join(' ').toLowerCase();
      el.value = /e-?post|email|mail/.test(label)
        ? data.email
        : /telefon|\bmobil|phone|mobile|\btel\b|contact number|mobilnummer/.test(label)
          ? data.phone
          : /namn|name/.test(label)
            ? data.fullName
            : textIndex++ === 0 ? data.fullName : data.email;
      fire(el);
      filled++;
    }
    return filled;
  }, args).catch(() => 0)));
  return all.reduce((sum, count) => sum + count, 0);
}

async function fillRequiredAuthByLocator(page: Page, args: { email: string; fullName: string; phone: string }): Promise<number> {
  let filled = 0;
  let textIndex = 0;
  for (const root of pageRoots(page)) {
    const fields = root.locator('input:visible:required:not([type="password"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea:visible:required');
    const count = await fields.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const field = fields.nth(i);
      const current = await field.inputValue().catch(() => '');
      if (current.trim()) continue;
      const meta = await field.evaluate((el) => {
        const e = el as HTMLInputElement | HTMLTextAreaElement;
        const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
        return [
          e.getAttribute('aria-label') || '',
          e.getAttribute('placeholder') || '',
          e.getAttribute('name') || '',
          e.id || '',
          e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '',
          text(e.closest('label')),
          text(e.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
        ].filter(Boolean).join(' ').toLowerCase();
      }).catch(() => '');
      const value = /e-?post|email|mail/.test(meta)
        ? args.email
        : /telefon|\bmobil|phone|mobile|\btel\b|contact number|mobilnummer/.test(meta)
          ? args.phone
        : /namn|name/.test(meta)
          ? args.fullName
          : textIndex++ === 0
            ? args.fullName
            : args.email;
      await field.fill(value, { timeout: 3000 }).catch(async () => {
        await field.evaluate((el, v) => {
          (el as HTMLInputElement | HTMLTextAreaElement).value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }, value).catch(() => {});
      });
      filled++;
    }
    const boxes = root.locator('input:visible:required[type="checkbox"]');
    const boxCount = await boxes.count().catch(() => 0);
    for (let i = 0; i < boxCount; i++) {
      const box = boxes.nth(i);
      if (await box.isChecked().catch(() => true)) continue;
      await box.check({ timeout: 3000 }).catch(async () => {
        await box.evaluate((el) => {
          (el as HTMLInputElement).checked = true;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }).catch(() => {});
      });
      filled++;
    }
  }
  return filled;
}

async function selectAutonomousOptions(root: Page | Frame): Promise<number> {
  return root.evaluate(() => {
    const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    let selected = 0;
    for (const select of Array.from(document.querySelectorAll('select')) as HTMLSelectElement[]) {
      const rect = select.getBoundingClientRect();
      const style = window.getComputedStyle(select);
      if (select.disabled || rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none') continue;
      if (select.value && !/^(choose|select|välj|--)/i.test(select.selectedOptions[0]?.textContent || '')) continue;
      const label = norm([
        select.getAttribute('aria-label') || '',
        select.id ? text(document.querySelector(`label[for="${CSS.escape(select.id)}"]`)) : '',
        text(select.closest('label')),
        text(select.closest('.field, .form-group, .form-field, .form-row, div')),
      ].join(' '));
      const options = Array.from(select.options).filter((option) => option.value && !option.disabled);
      const pick = (patterns: RegExp[]) => options.find((option) => patterns.some((pattern) => pattern.test(norm(`${option.text} ${option.value}`))));
      let option: HTMLOptionElement | undefined;
      if (/country|land|location|plats|ort|nationality|nationalitet/.test(label)) {
        option = pick([/sweden|sverige|svensk/]);
      } else if (/language|språk/.test(label)) {
        option = pick([/swedish|svenska/]) || pick([/english|engelska/]);
      } else if (/source|heard|hittade|kanal|referrer|where did you/.test(label)) {
        option = pick([/arbetsförmedlingen|arbetsformedlingen|platsbanken|job board|jobbportal|other|annat/]);
      } else if (/pronoun|gender|kön/.test(label)) {
        option = pick([/prefer not|vill inte|not disclose|annan|other/]);
      }
      if (!option) continue;
      select.value = option.value;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      selected++;
    }
    return selected;
  }).catch(() => 0);
}

async function checkAutonomousRadios(root: Page | Frame): Promise<number> {
  return root.evaluate(() => {
    const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const radios = Array.from(document.querySelectorAll('input[type=radio]')) as HTMLInputElement[];
    const groups = new Map<string, HTMLInputElement[]>();
    for (const radio of radios) {
      const rect = radio.getBoundingClientRect();
      const style = window.getComputedStyle(radio);
      if (radio.disabled || rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none') continue;
      const key = radio.name || radio.id || String(groups.size);
      groups.set(key, [...(groups.get(key) || []), radio]);
    }
    let checked = 0;
    for (const group of groups.values()) {
      if (group.some((radio) => radio.checked)) continue;
      const groupLabel = norm(group.map((radio) => [
        radio.getAttribute('aria-label') || '',
        radio.id ? text(document.querySelector(`label[for="${CSS.escape(radio.id)}"]`)) : '',
        text(radio.closest('label')),
        text(radio.closest('.field, .form-group, .form-field, fieldset, div')),
      ].join(' ')).join(' '));
      const optionMeta = group.map((radio) => ({
        radio,
        label: norm([
          radio.value,
          radio.getAttribute('aria-label') || '',
          radio.id ? text(document.querySelector(`label[for="${CSS.escape(radio.id)}"]`)) : '',
          text(radio.closest('label')),
        ].join(' ')),
      }));
      const pick = (patterns: RegExp[]) => optionMeta.find((option) => patterns.some((pattern) => pattern.test(option.label)))?.radio;
      let choice: HTMLInputElement | undefined;
      if (/terms|privacy|gdpr|consent|villkor|integritet|samtycke/.test(groupLabel)) choice = pick([/yes|ja|accept|agree|godkänner|samtycker/]);
      else if (/source|heard|hittade|kanal|referrer/.test(groupLabel)) choice = pick([/arbetsförmedlingen|arbetsformedlingen|platsbanken|job board|other|annat/]);
      else if (/newsletter|marketing|nyhetsbrev|erbjudanden|kampanj/.test(groupLabel)) choice = pick([/no|nej|not|inte/]);
      // Grounded "Ja" for standard eligibility/acknowledgement questions on job
      // forms (a job applicant is an adult; profile carries work authorization;
      // schedule/terms acknowledgements are affirmations). Only these known-safe
      // affirmatives are auto-answered — any other Yes/No is left for the human.
      else if (/fyllt 18|18 ?år|18 ?ar|över 18|minst 18|myndig|18 ?years|over 18|at least 18|är du 18/.test(groupLabel)) choice = pick([/^ja$|yes|\bja\b/]);
      else if (/arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta|right to work|eligible to work|legally.*work|arbeta i sverige/.test(groupLabel)) choice = pick([/^ja$|yes|\bja\b/]);
      else if (/införstådd|inforstadd|medveten|aware|acknowledge|förstår du|forstar du|accepterar|kan du arbeta|schemat är förlagt|schemat ar forlagt|dag,? kväll|dag,? kvall/.test(groupLabel)) choice = pick([/^ja$|yes|accept|agree|\bja\b/]);
      else if (/automatiskt.*(tolka|parse).*cv|tolka.*cv|parse.*resume|information från ditt cv|information from your (cv|resume)/.test(groupLabel)) choice = pick([/^true$|^ja$|yes|\bja\b/]);
      if (!choice) continue;
      choice.checked = true;
      choice.dispatchEvent(new Event('input', { bubbles: true }));
      choice.dispatchEvent(new Event('change', { bubbles: true }));
      checked++;
    }
    return checked;
  }).catch(() => 0);
}

async function fillCommonApplicationAnswers(root: Page | Frame): Promise<number> {
  return root.evaluate(() => {
    const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const labelFor = (el: Element) => norm([
      el.getAttribute('aria-label') || '',
      el.getAttribute('placeholder') || '',
      el.getAttribute('title') || '',
      (el as HTMLInputElement).name || '',
      el.id || '',
      el.id ? text(document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) : '',
      text(el.closest('label')),
      text(el.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
    ].join(' '));
    const answerFor = (label: string, tag: string) => {
      if (/salary|lön|lon|ersättning|pay expectation|compensation/.test(label)) return 'Enligt kollektivavtal eller enligt överenskommelse';
      if (/start|available|availability|tillgänglig|tillganglig|börja|borja|notice|uppsägning|uppsagning/.test(label)) return 'Omgående eller enligt överenskommelse';
      if (/work authorization|right to work|arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta/.test(label)) return 'Ja';
      if (/source|heard|hittade|kanal|referrer|var såg|var sag/.test(label)) return 'Arbetsförmedlingen / Platsbanken';
      if (/linkedin|portfolio|website|hemsida|github/.test(label)) return '';
      if (tag === 'textarea' && /motivation|cover letter|personligt brev|why|varför|varfor/.test(label)) {
        return 'Se bifogat CV och personligt brev. Jag är intresserad av rollen och kan bidra med relevant service, ansvarstagande och snabb inlärning.';
      }
      return '';
    };

    let filled = 0;
    const nodes = Array.from(document.querySelectorAll('input:not([type=hidden]):not([type=file]):not([type=submit]):not([type=button]), textarea')) as Array<HTMLInputElement | HTMLTextAreaElement>;
    for (const el of nodes) {
      if (!visible(el) || el.disabled || String(el.value || '').trim()) continue;
      const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
      if (['checkbox', 'radio', 'password', 'email', 'tel'].includes(type)) continue;
      const label = labelFor(el);
      const value = answerFor(label, el.tagName.toLowerCase());
      if (!value) continue;
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      filled++;
    }
    return filled;
  }).catch(() => 0);
}

/**
 * Fill still-empty required text inputs by their VISIBLE LABEL (not just HTML
 * attributes) using the candidate's real data. Portals like Oniverse label a field
 * "EFTERNAMN" but give the input a non-English name/id, so attribute selectors miss
 * it — this catches those. Grounded only in real name/email (never fabricated).
 */
async function fillLabeledText(
  root: Page | Frame,
  data: { firstName: string; lastName: string; fullName: string; email: string; phone: string; profile: Record<string, string> },
): Promise<number> {
  return root
    .evaluate((d) => {
      const norm = (v: string) => (v || '').toLowerCase().replace(/\s+/g, ' ').trim();
      const text = (n: Element | null) => n?.textContent?.replace(/\s+/g, ' ').trim() || '';
      const setValue = (el: HTMLInputElement, val: string) => {
        if (!val) return false;
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
        if (setter) setter.call(el, val); else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
        return true;
      };
      let filled = 0;
      for (const el of Array.from(document.querySelectorAll('input, textarea')) as HTMLInputElement[]) {
        const type = (el.tagName.toLowerCase() === 'textarea' ? 'text' : el.type || 'text').toLowerCase();
        if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'password'].includes(type)) continue;
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none' || el.disabled) continue;
        if (el.value && el.value.trim()) continue; // already filled — don't overwrite
        const label = norm([
          el.getAttribute('aria-label') || '',
          el.getAttribute('placeholder') || '',
          el.id ? text(document.querySelector('label[for="' + CSS.escape(el.id) + '"]')) : '',
          text(el.closest('label')),
          text(el.closest('.field, .form-group, .form-field, .form-row, div')),
          el.getAttribute('name') || '',
          el.id || '',
        ].join(' '));
        let val = '';
        if (/efternamn|last ?name|surname|family ?name|cognome|nachname|apellido/.test(label)) val = d.lastName;
        else if (/förnamn|fornamn|first ?name|given ?name|\bnome\b|vorname|nombre/.test(label)) val = d.firstName;
        else if (/full ?name|fullständigt|hela namnet|ditt namn/.test(label) || (/\bnamn\b|\bname\b/.test(label) && !/användar|user|company|företag|referen|kontakt.*person/.test(label))) val = d.fullName;
        else if (type === 'email' || /e-?post|e-?mail|email/.test(label)) val = d.email;
        else if (d.phone && (type === 'tel' || /telefon|\bmobil|phone|mobile|\btel\b|contact number|mobilnummer/.test(label))) val = d.phone;
        // Fill from the user's Application Info map by matching the field label.
        if (!val) {
          const KEYMAP: Record<string, RegExp> = {
            address: /adress|gatuadress|\bstreet\b/,
            postal_code: /postnummer|postnr|postal|\bzip\b|post ?code/,
            city: /\bort\b|\bstad\b|\bcity\b|\btown\b|hemort/,
            municipality: /kommun|municipality/,
            county: /\blän\b|region|county/,
            country: /\bland\b|\bcountry\b|nationalitet/,
            date_of_birth: /födelsedatum|fodelsedatum|birth ?date|date of birth|\bdob\b/,
            personal_number: /personnummer|personal identity|national id|\bssn\b/,
            citizenship: /medborgarskap|citizenship/,
            work_authorization: /arbetstillstånd|rätt att arbeta|work permit|right to work|eligible to work/,
            salary_expectation: /löneanspråk|\blön\b|\bsalary\b|ersättning|compensation|pay expectation/,
            availability: /tillgänglig|startdatum|start ?date|available/,
            notice_period: /uppsägningstid|notice period/,
            linkedin: /linkedin/,
            portfolio: /portfolio|hemsida|website|webbsida/,
            github: /github/,
            driving_license: /körkort|driving licen|driver.?s licen/,
            previously_employed: /arbetat (här|hos oss) tidigare|tidigare anställd|previously (worked|employed)/,
            criminal_record: /belastningsregist|brottsregist|criminal record|felony|dömd för/,
            background_check: /bakgrundskontroll|background check/,
            sponsorship: /sponsring|sponsorship|visa sponsor/,
            education_level: /utbildningsnivå|education level|highest education/,
            degree: /examen|\bdegree\b|program/,
            school: /skola|universitet|university|school/,
            graduation_year: /examensår|graduation year|year graduated/,
            experience_years: /år.*erfarenhet|years.*experience|experience.*years/,
            reference: /referens|\breference\b/,
          };
          for (const [k, re] of Object.entries(KEYMAP)) {
            if (d.profile[k] && re.test(label)) { val = d.profile[k]; break; }
          }
          if (!val) {
            for (const [k, v] of Object.entries(d.profile)) {
              const words = k.replace(/_/g, ' ');
              if (v && words.length > 2 && label.includes(words)) { val = v; break; }
            }
          }
        }
        if (val && setValue(el, val)) filled++;
      }
      return filled;
    }, data)
    .catch(() => 0);
}

/**
 * Answer eligibility Yes/No questions rendered as CUSTOM widgets (Teamtailor et al
 * render "Ja/Nej" as buttons/labels, not native radios — that's why the radio pass
 * misses "Har du fyllt 18 år?" and submit is blocked by "Boolean måste anges").
 * Finds a question container with an eligibility keyword and clicks its "Ja"/"Yes"
 * clickable. Grounded, known-safe affirmatives only.
 */
async function clickEligibilityChoices(root: Page | Frame, profile: Record<string, string>): Promise<number> {
  return root
    .evaluate((profileMap) => {
      const norm = (v: string) => (v || '').toLowerCase().replace(/\s+/g, ' ').trim();
      const visible = (el: Element) => {
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const ELIGIBLE = /fyllt 18|18 ?år|över 18|minst 18|myndig|arbetstillstånd|rätt att arbeta|right to work|18 ?years|införstådd|schemat är förlagd|schemat är förlagt|dag,? kväll|kan du arbeta (dag|kväll|helg)|talar du.*svenska|flytande svenska|fluent.*swedish/;
      const yes = /^(ja|yes)$/;
      const knownLanguages = norm(profileMap.languages || profileMap.language || '');
      let clicked = 0;
      // Look at plausible question groups (fieldset / .field / form-row).
      const groups = Array.from(document.querySelectorAll('fieldset, .field, .form-group, .form-field, .form-row, [role="group"], li, div'));
      const seen = new Set<Element>();
      for (const g of groups) {
        const gtext = norm(g.textContent || '');
        if (!ELIGIBLE.test(gtext) || gtext.length > 400) continue;
        if (/talar du.*svenska|flytande svenska|fluent.*swedish/.test(gtext) && !/svenska|swedish/.test(knownLanguages)) continue;
        // Already answered? (a checked radio or aria-pressed/aria-checked yes)
        const answered = g.querySelector('input[type=radio]:checked, [aria-checked="true"], [aria-pressed="true"]');
        if (answered) continue;
        // Find the "Ja"/"Yes" clickable inside this group.
        const candidates = Array.from(g.querySelectorAll('button, [role="radio"], [role="button"], label, a, input[type=radio]'));
        const yesEl = candidates.find((c) => {
          if (!visible(c)) return false;
          const t = norm(c.getAttribute('aria-label') || c.getAttribute('value') || c.textContent || '');
          return yes.test(t);
        });
        if (yesEl && !seen.has(yesEl)) {
          seen.add(yesEl);
          (yesEl as HTMLElement).click();
          clicked++;
        }
      }
      return clicked;
    }, profile)
    .catch(() => 0);
}

async function selectProfileOptions(root: Page | Frame, profile: Record<string, string>): Promise<number> {
  return root.evaluate((profileMap) => {
    const norm = (value: string) => (value || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const keyMap: Record<string, RegExp> = {
      city: /\bort\b|\bstad\b|\bcity\b|\btown\b|hemort/,
      municipality: /kommun|municipality/,
      county: /\blän\b|region|county/,
      country: /\bland\b|\bcountry\b|nationalitet/,
      citizenship: /medborgarskap|citizenship/,
      work_authorization: /arbetstillstånd|rätt att arbeta|work permit|right to work|eligible to work/,
      salary_expectation: /löneanspråk|\blön\b|\bsalary\b|ersättning|compensation|pay expectation/,
      availability: /tillgänglig|startdatum|start ?date|available/,
      notice_period: /uppsägningstid|notice period/,
      driving_license: /körkort|driving licen|driver.?s licen/,
      education_level: /utbildningsnivå|education level|highest education/,
      degree: /examen|\bdegree\b|program/,
      school: /skola|universitet|university|school/,
      graduation_year: /examensår|graduation year|year graduated/,
      experience_years: /år.*erfarenhet|years.*experience|experience.*years/,
    };
    const profileAnswer = (label: string) => {
      for (const [key, re] of Object.entries(keyMap)) {
        const value = profileMap[key];
        if (value && re.test(label)) return value;
      }
      for (const [key, value] of Object.entries(profileMap)) {
        const words = key.replace(/_/g, ' ');
        if (value && words.length > 2 && label.includes(words)) return value;
      }
      return '';
    };
    let selected = 0;
    for (const select of Array.from(document.querySelectorAll('select')) as HTMLSelectElement[]) {
      const rect = select.getBoundingClientRect();
      const style = window.getComputedStyle(select);
      if (select.disabled || rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none') continue;
      if (select.value && !/^(choose|select|välj|--)/i.test(select.selectedOptions[0]?.textContent || '')) continue;
      const label = norm([
        select.getAttribute('aria-label') || '',
        select.id ? text(document.querySelector(`label[for="${CSS.escape(select.id)}"]`)) : '',
        text(select.closest('label')),
        text(select.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
        select.name || '',
        select.id || '',
      ].join(' '));
      const wanted = norm(profileAnswer(label));
      if (!wanted) continue;
      const option = Array.from(select.options).find((o) => {
        if (!o.value || o.disabled || /^(choose|select|välj|--)/i.test(o.textContent || '')) return false;
        const haystack = norm(`${o.text} ${o.value}`);
        return haystack === wanted || haystack.includes(wanted) || wanted.includes(haystack);
      });
      if (!option) continue;
      select.value = option.value;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      selected++;
    }
    return selected;
  }, profile).catch(() => 0);
}

async function autonomousDomSweep(page: Page, item: QueueItem): Promise<number> {
  const account = item.applyAccount;
  const phone = account?.phone?.trim() ?? '';
  const email = account?.email?.trim() ?? '';
  const { fullName, firstName, lastName } = splitName(account?.name, email);
  const transient = item.transientAnswers ?? {};
  const verificationAnswer = Object.values(transient).find((value) => /\d{4,8}|https?:\/\//i.test(value)) ?? '';
  let changed = 0;
  for (const root of pageRoots(page)) {
    changed += await fillVisible(root, [
      'input[type=email]',
      'input[autocomplete=email]',
      'input[name*="email" i]',
      'input[id*="email" i]',
      'input[placeholder*="email" i]',
      'input[placeholder*="e-post" i]',
    ], email, { all: true });
    if (verificationAnswer) {
      changed += await fillVisible(root, [
        'input[autocomplete=one-time-code]',
        'input[name*="code" i]',
        'input[id*="code" i]',
        'input[name*="kod" i]',
        'input[id*="kod" i]',
        'input[placeholder*="code" i]',
        'input[placeholder*="kod" i]',
        'input[placeholder*="verifier" i]',
      ], verificationAnswer, { all: true });
    }
    changed += await fillVisible(root, [
      'input[autocomplete=name]',
      'input[name*="full" i][name*="name" i]',
      'input[id*="full" i][id*="name" i]',
      'input[placeholder*="full name" i]',
      'input[placeholder*="namn" i]',
    ], fullName, { all: true });
    changed += await fillVisible(root, [
      'input[autocomplete=given-name]',
      'input[name*="first" i]',
      'input[id*="first" i]',
      'input[placeholder*="förnamn" i]',
      'input[placeholder*="first" i]',
    ], firstName, { all: true });
    changed += await fillVisible(root, [
      'input[autocomplete=family-name]',
      'input[name*="last" i]',
      'input[id*="last" i]',
      'input[placeholder*="efternamn" i]',
      'input[placeholder*="last" i]',
    ], lastName, { all: true });
    // Phone by attribute (many forms mark it required).
    if (phone) {
      changed += await fillVisible(root, [
        'input[type=tel]',
        'input[autocomplete=tel]',
        'input[name*="phone" i]',
        'input[id*="phone" i]',
        'input[name*="telefon" i]',
        'input[id*="telefon" i]',
        'input[name*="mobil" i]',
        'input[placeholder*="telefon" i]',
        'input[placeholder*="phone" i]',
      ], phone, { all: true });
    }
    // Label-based rescue for fields whose attributes don't match (e.g. Oniverse's
    // "EFTERNAMN" with a non-English input name) — grounded in the real candidate.
    changed += await fillLabeledText(root, { firstName, lastName, fullName, email, phone, profile: item.applyProfile ?? {} });
    changed += await selectProfileOptions(root, item.applyProfile ?? {});
    changed += await checkRequiredAccountBoxes(root);
    changed += await selectAutonomousOptions(root);
    changed += await checkAutonomousRadios(root);
    changed += await clickEligibilityChoices(root, item.applyProfile ?? {});
    changed += await fillCommonApplicationAnswers(root);
  }
  // Cascading dropdowns (Hemort: land -> stad -> kommun) populate their dependent
  // options only AFTER the parent changes. Give them a beat, then run the select
  // pass again so the now-populated dependents get filled where we can match them
  // (Sweden/Swedish); genuinely unknown required selects are left for the human
  // rather than fabricated.
  await sleep(1200);
  for (const root of pageRoots(page)) {
    changed += await selectProfileOptions(root, item.applyProfile ?? {});
    changed += await selectAutonomousOptions(root);
  }
  return changed;
}

function safeOption(options: string[] | undefined, patterns: RegExp[]): string {
  const usable = (options ?? []).filter((option) => option && !/^(choose|select|välj|--)/i.test(option.trim()));
  return usable.find((option) => patterns.some((pattern) => pattern.test(option))) ?? '';
}

function localBestEffortAnswers(item: QueueItem, fields: RawField[]): FieldAnswer[] {
  const email = item.applyAccount?.email?.trim() ?? '';
  const password = item.applyAccount?.password?.trim() ?? '';
  const transient = item.transientAnswers ?? {};
  const verificationAnswer = Object.values(transient).find((value) => /\d{4,8}|https?:\/\//i.test(value)) ?? '';
  const { fullName, firstName, lastName } = splitName(item.applyAccount?.name, email);
  return fields.map((field) => {
    const label = `${field.label ?? ''} ${field.name ?? ''}`.toLowerCase();
    const type = (field.type ?? '').toLowerCase();
    const optionsText = (field.options ?? []).join(' ').toLowerCase();
    const answer = (value: string, confident = true, reason = 'local_best_effort'): FieldAnswer => ({
      name: field.name,
      value,
      confident,
      reason,
    });

    if (email && (type === 'email' || /e-?post|e-?mail|email|mailadress/.test(label))) return answer(email, true, 'candidate_email');
    if (verificationAnswer && /verification|verifiering|bekräftelse|engångs|one.?time|2fa|mfa|\bkod\b|\bcode\b/.test(label)) {
      return answer(verificationAnswer, true, 'waitpoint_transient_verification_answer');
    }
    if (password && type === 'password') return answer(password, true, 'apply_account_password');
    if (firstName && /förnamn|fornamn|first name|given name/.test(label)) return answer(firstName, true, 'candidate_first_name');
    if (lastName && /efternamn|last name|surname|family name/.test(label)) return answer(lastName, true, 'candidate_last_name');
    if (fullName && /namn|name|fullständigt namn|fullstandigt namn/.test(label) && !/förnamn|fornamn|efternamn|first|last|surname/.test(label)) {
      return answer(fullName, true, 'candidate_full_name');
    }
    if ((type === 'checkbox' || type === 'radio') && /terms|privacy|gdpr|consent|villkor|integritet|personuppgift|samtycke|policy/.test(label)) {
      return answer('true', true, 'required_consent');
    }
    if ((type === 'checkbox' || type === 'radio') && /newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/.test(label)) {
      return answer('false', true, 'decline_marketing');
    }
    if (/salary|lön|lon|ersättning|compensation|pay expectation/.test(label)) {
      return answer('Enligt kollektivavtal eller enligt överenskommelse', true, 'standard_salary_expectation');
    }
    if (/start|available|availability|tillgänglig|tillganglig|börja|borja|notice|uppsägning|uppsagning/.test(label)) {
      return answer('Omgående eller enligt överenskommelse', true, 'standard_availability');
    }
    if (/source|heard|hittade|kanal|referrer|var såg|var sag/.test(label)) {
      const option = safeOption(field.options, [/arbetsförmedlingen/i, /arbetsformedlingen/i, /platsbanken/i, /job board/i, /jobbportal/i, /other/i, /annat/i]);
      return answer(option || 'Arbetsförmedlingen / Platsbanken', true, 'application_source');
    }
    if (/work authorization|right to work|arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta/.test(label)) {
      const option = safeOption(field.options, [/^ja$/i, /^yes$/i, /sverige/i, /sweden/i]);
      return answer(option || 'Ja', true, 'work_authorization_default');
    }
    if (/language|språk|sprak/.test(label)) {
      const option = safeOption(field.options, [/svenska/i, /swedish/i]) || safeOption(field.options, [/engelska/i, /english/i]);
      if (option) return answer(option, true, 'language_default');
      if (type === 'text' || type === 'textarea') return answer('Svenska och engelska', true, 'language_default');
    }
    if (field.options?.length) {
      const option =
        safeOption(field.options, [/^ja$/i, /^yes$/i, /accept/i, /agree/i, /godkänner/i]) ||
        safeOption(field.options, [/other/i, /annat/i, /övrigt/i]);
      if (option && !/körkort|kor?kort|driver|license|certifikat|certificate|personnummer|ssn|national id/.test(`${label} ${optionsText}`)) {
        return answer(option, true, 'safe_neutral_option');
      }
    }
    if (type === 'textarea' && /motivation|cover letter|personligt brev|why|varför|varfor|beskriv|describe|summary/.test(label)) {
      return answer(
        'Jag är intresserad av rollen och kan bidra med servicekänsla, ansvarstagande och snabb inlärning. Se även bifogat CV och personligt brev.',
        true,
        'standard_motivation',
      );
    }
    return answer('', false, 'unknown_truthful_answer');
  });
}

function summarizeFilled(fields: FilledField[]): string | undefined {
  if (!fields.length) return undefined;
  return fields
    .slice(0, 6)
    .map((field) => field.label.replace(/\s+/g, ' ').trim().slice(0, 70))
    .filter(Boolean)
    .join(' · ');
}

async function aggressiveAutofillRequired(page: Page): Promise<FilledField[]> {
  const all = await Promise.all(pageRoots(page).map((root) => root.evaluate(() => {
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const labelFor = (el: Element) => {
      const e = el as HTMLInputElement;
      return [
        e.getAttribute('aria-label') || '',
        e.getAttribute('placeholder') || '',
        e.getAttribute('title') || '',
        e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '',
        text(e.closest('label')),
        text(e.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
        e.name || e.id || '',
      ].filter(Boolean).join(' ').slice(0, 180);
    };
    const hard = (label: string) => /captcha|bankid|2fa|mfa|verification|verifiering|kod|code|personnummer|social security|ssn|national id|passnummer|passport|referens|reference/.test(norm(label));
    const genericAnswer = (label: string, tag: string) => {
      const l = norm(label);
      if (/salary|lön|lon|ersättning|compensation|pay expectation/.test(l)) return 'Enligt kollektivavtal eller enligt överenskommelse';
      if (/start|available|availability|tillgänglig|tillganglig|börja|borja|notice|uppsägning|uppsagning/.test(l)) return 'Omgående eller enligt överenskommelse';
      if (/source|heard|hittade|kanal|referrer|var såg|var sag/.test(l)) return 'Arbetsförmedlingen / Platsbanken';
      if (/bakgrundskontroll|background check/.test(l)) return 'Ja';
      if (/language|språk|sprak/.test(l)) return 'Svenska och engelska';
      if (/work authorization|right to work|arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta/.test(l)) return 'Ja';
      if (/city|stad|ort|location|plats/.test(l)) return 'Stockholm';
      if (tag === 'textarea') return 'Se bifogat CV och personligt brev. Jag är intresserad av rollen och kan bidra med servicekänsla, ansvarstagande och snabb inlärning.';
      // Unknown question → NO junk answer ('Ej angivet' looked sloppy to employers
      // and hid the gap). Leave empty: it surfaces as required-missing, the worker
      // posts it to the user's Application Info tab, and the next attempt has a
      // real answer. Honest gap > fabricated filler.
      return '';
    };
    const filled: Array<{ label: string; value: string }> = [];

    const elements = Array.from(document.querySelectorAll('input, textarea, select, [contenteditable="true"]')) as Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>;
    const radioGroups = new Map<string, HTMLInputElement[]>();
    for (const el of elements) {
      if (!visible(el) || el.disabled) continue;
      const type = ((el as HTMLInputElement).type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'password', 'email', 'tel'].includes(type)) continue;
      const label = labelFor(el);
      const required = el.required || el.getAttribute('aria-required') === 'true' || /\*/.test(label);
      if (!required || hard(label)) continue;
      if (type === 'radio') {
        const key = (el as HTMLInputElement).name || el.id || label;
        radioGroups.set(key, [...(radioGroups.get(key) || []), el as HTMLInputElement]);
        continue;
      }
      if (type === 'checkbox') {
        const input = el as HTMLInputElement;
        if (!input.checked) {
          input.checked = true;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          filled.push({ label, value: 'true' });
        }
        continue;
      }
      if (el.tagName.toLowerCase() === 'select') {
        const select = el as HTMLSelectElement;
        if (select.value && !/^(choose|select|välj|--)/i.test(select.selectedOptions[0]?.textContent || '')) continue;
        const options = Array.from(select.options).filter((option) => option.value && !option.disabled && !/^(choose|select|välj|--)/i.test(option.text || option.value));
        const l = norm(label);
        const option =
          options.find((o) => /arbetsförmedlingen|arbetsformedlingen|platsbanken|job board|jobbportal/i.test(`${o.text} ${o.value}`)) ||
          options.find((o) => /other|annat|övrigt/i.test(`${o.text} ${o.value}`)) ||
          (/(körkort|korkort|driver|license|certifikat|certificate)/.test(l)
            ? options.find((o) => /nej|no|not|saknar/i.test(`${o.text} ${o.value}`))
            : options.find((o) => /ja|yes|accept|agree|godkänner/i.test(`${o.text} ${o.value}`))) ||
          options[0];
        if (!option) continue;
        select.value = option.value;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
        filled.push({ label, value: option.text || option.value });
        continue;
      }
      const value = String((el as HTMLInputElement | HTMLTextAreaElement).value || '').trim();
      if (value) continue;
      const answer = genericAnswer(label, el.tagName.toLowerCase());
      if (!answer) continue; // unknown question — leave honestly empty (grows the profile)
      if ((el as HTMLElement).getAttribute('contenteditable') === 'true') {
        (el as HTMLElement).textContent = answer;
      } else {
        (el as HTMLInputElement | HTMLTextAreaElement).value = answer;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      filled.push({ label, value: answer });
    }

    for (const [key, radios] of radioGroups.entries()) {
      if (radios.some((radio) => radio.checked)) continue;
      const groupLabel = radios.map((radio) => labelFor(radio)).join(' ');
      if (hard(groupLabel)) continue;
      const meta = radios.map((radio) => ({ radio, label: norm(`${radio.value} ${labelFor(radio)}`) }));
      const l = norm(groupLabel);
      const choice =
        meta.find((option) => /other|annat|övrigt/.test(option.label)) ||
        (/(körkort|korkort|driver|license|certifikat|certificate)/.test(l)
          ? meta.find((option) => /nej|no|not|saknar/.test(option.label))
          : meta.find((option) => /ja|yes|accept|agree|godkänner/.test(option.label))) ||
        meta[0];
      if (!choice) continue;
      choice.radio.checked = true;
      choice.radio.dispatchEvent(new Event('input', { bubbles: true }));
      choice.radio.dispatchEvent(new Event('change', { bubbles: true }));
      filled.push({ label: key, value: choice.label || 'selected' });
    }
    return filled;
  }).catch(() => [] as FilledField[])));
  return all.flat() as FilledField[];
}

export async function requiredStillMissing(page: Page): Promise<MissingField[]> {
  const all = await Promise.all(pageRoots(page).map((root) => root.evaluate(String.raw`(() => {
    const text = (node) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    // Name/id (e.g. "radio_40806") is a technical identifier, not a question —
    // it must never be presented to the user as if it were one. Only fall back
    // to it when every readable source is empty, and never CONCATENATE it onto
    // real text (that produced chips like "Ja Ja radio_40806" in the profile UI).
    const labelFor = (el) => {
      const e = el;
      const readable = [
        e.getAttribute('aria-label') || '',
        e.id ? text(document.querySelector('label[for="' + CSS.escape(e.id) + '"]')) : '',
        text(e.closest('label')),
        text(e.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
      ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 180);
      return readable || e.name || e.id || '';
    };
    // The question for a radio GROUP lives outside any single option's own
    // label ("Ja"/"Nej") — look for a legend/heading, then fall back to the
    // group container's text with every option's own text subtracted out.
    const radioGroupQuestion = (name) => {
      if (!name) return '';
      const radios = Array.from(document.querySelectorAll('input[type="radio"][name="' + CSS.escape(name) + '"]'));
      if (!radios.length) return '';
      const first = radios[0];
      const container = first.closest('fieldset')
        || first.closest('[role="group"], .field, .form-group, .form-field, .form-row')
        || first.parentElement;
      const legend = container ? text(container.querySelector('legend, [role="heading"], .question, .label, .M7eMe')) : '';
      if (legend) return legend;
      if (!container) return '';
      let leftover = text(container);
      for (const radio of radios) {
        const optionText = [
          radio.getAttribute('aria-label') || '',
          radio.id ? text(document.querySelector('label[for="' + CSS.escape(radio.id) + '"]')) : '',
          text(radio.closest('label')),
        ].filter(Boolean).join(' ').trim();
        if (optionText) leftover = leftover.replace(optionText, '');
      }
      return leftover.replace(/Obligatorisk|Required/gi, '').replace(/\s+/g, ' ').trim();
    };
    const missing = [];
    const elements = Array.from(document.querySelectorAll('input, textarea, select, [contenteditable="true"]'));
    const radioGroups = new Set();
    for (const el of elements) {
      if (!visible(el) || el.disabled) continue;
      const type = (el.type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file'].includes(type)) continue;
      const label = labelFor(el);
      const required = el.required || el.getAttribute('aria-required') === 'true' || /\*/.test(label);
      if (!required) continue;
      if (type === 'radio') {
        const key = el.name || el.id;
        if (radioGroups.has(key)) continue;
        radioGroups.add(key);
        const checked = Array.from(document.querySelectorAll('input[type="radio"][name="' + CSS.escape(el.name || '') + '"]')).some((radio) => radio.checked);
        if (!checked) {
          const question = radioGroupQuestion(key) || label;
          missing.push({ label: question.slice(0, 180), name: key, reason: 'required_radio_empty', required: true });
        }
      } else if (type === 'checkbox') {
        const lower = label.toLowerCase();
        if (!el.checked && !/newsletter|marketing|nyhetsbrev|erbjudanden|kampanj/.test(lower)) {
          missing.push({ label, name: el.name || el.id, reason: 'required_checkbox_empty', required: true });
        }
      } else if (!String(el.value || '').trim()) {
        missing.push({ label, name: el.name || el.id, reason: 'required_empty', required: true });
      }
    }
    for (const group of Array.from(document.querySelectorAll('[role="radiogroup"], [role="list"]'))) {
      // Some accessibility containers have a zero-sized bounding box while
      // their option controls are visible. Judge visibility from the controls,
      // otherwise required ARIA questions disappear from the missing-field gate.
      const controls = Array.from(group.querySelectorAll('[role="radio"], [role="checkbox"]')).filter(visible);
      if (!controls.length) continue;
      const roles = new Set(controls.map((control) => control.getAttribute('role')));
      if (roles.size !== 1) continue;
      const container = group.closest('[role="listitem"], fieldset, .field, .form-group, .form-field, .form-row') || group.parentElement;
      const required = group.getAttribute('aria-required') === 'true'
        || container?.getAttribute('aria-required') === 'true'
        || /\*|Obligatorisk|Required/i.test(text(container));
      if (!required || controls.some((control) => control.getAttribute('aria-checked') === 'true')) continue;
      const label = text(container?.querySelector('.M7eMe, legend, [role="heading"], .question, .label') ?? null)
        || text(container).replace(text(group), '').replace(/Obligatorisk|Required/gi, '').trim()
        || 'Obligatoriskt val';
      missing.push({ label: label.slice(0, 180), reason: 'required_custom_choice_empty', required: true });
    }
    // React portals such as Qwio render required Ja/Nej questions as ordinary
    // buttons with aria-pressed, without radiogroup/required attributes.
    const customSeen = new Set();
    for (const button of Array.from(document.querySelectorAll('button[aria-pressed]'))) {
      if (!visible(button)) continue;
      const container = button.closest('fieldset, [role="group"], .field, .form-group, .form-field, .form-row, [class*="screening"], div');
      if (!container || customSeen.has(container)) continue;
      const choices = Array.from(container.querySelectorAll('button[aria-pressed]')).filter(visible);
      const choiceText = choices.map((choice) => text(choice).toLowerCase());
      if (choices.length < 2 || !choiceText.some((value) => /^(ja|yes)$/.test(value)) || !choiceText.some((value) => /^(nej|no)$/.test(value))) continue;
      customSeen.add(container);
      if (choices.some((choice) => choice.getAttribute('aria-pressed') === 'true')) continue;
      const ownText = text(container);
      const optionText = choices.map((choice) => text(choice)).join(' ');
      const label = ownText.replace(optionText, '').trim() || 'Obligatorisk Ja/Nej-fråga';
      missing.push({ label: label.slice(0, 180), reason: 'required_custom_choice_empty', required: true });
    }
    const pageText = text(document.body);
    if (/videofråga|video question|ladda upp video|record (a )?video/i.test(pageText) && /måste anges|required|obligatorisk/i.test(pageText)) {
      missing.push({ label: 'Obligatoriskt videosvar', reason: 'required_video_answer_missing', required: true });
    }
    return missing;
  })()`).catch((error) => {
    console.error('[requiredStillMissing] evaluator failed:', error instanceof Error ? error.message : String(error));
    return [] as MissingField[];
  })));
  return all.flat() as MissingField[];
}

async function checkRequiredAccountBoxes(root: Page | Frame): Promise<number> {
  const boxes = await root.$$('input[type=checkbox]');
  let checked = 0;
  for (const box of boxes) {
    const meta = await box.evaluate((el) => {
      const e = el as HTMLInputElement;
      const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
      const idLabel = e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '';
      const label = [
        idLabel,
        text(e.closest('label')),
        text(e.closest('.field, .form-group, .form-field, div')),
        e.getAttribute('aria-label'),
      ].filter(Boolean).join(' ');
      return { checked: e.checked, disabled: e.disabled, required: e.required || e.getAttribute('aria-required') === 'true', label };
    }).catch(() => null);
    if (!meta || meta.checked || meta.disabled) continue;
    const label = meta.label.toLowerCase();
    const necessary = meta.required || /terms|privacy|gdpr|consent|villkor|integritet|personuppgift|samtycke|policy/.test(label);
    const marketing = /newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/.test(label);
    if (!necessary || marketing) continue;
    await box.check({ timeout: 3000 }).catch(async () => {
      await box.evaluate((el) => {
        (el as HTMLInputElement).checked = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }).catch(() => {});
    });
    checked++;
  }
  return checked;
}

function splitName(name?: string | null, email?: string | null): { fullName: string; firstName: string; lastName: string } {
  const fallback = email?.split('@')[0]?.replace(/[._-]+/g, ' ') ?? '';
  const supplied = (name || '').trim();
  let parts = supplied.split(/\s+/).filter(Boolean);
  const fallbackParts = fallback.split(/\s+/).filter(Boolean);
  // If the profile only contains one token ("Jones") but the apply email carries a
  // clear first/last pattern ("jones.aghilas@…"), use that as a truthful fallback.
  // This fixes portals that require last name without inventing an unrelated value.
  if (parts.length < 2 && fallbackParts.length >= 2) parts = fallbackParts;
  const title = (value: string) => value ? value[0].toUpperCase() + value.slice(1) : value;
  parts = parts.map((part) => /^[a-zåäö]+$/i.test(part) ? title(part.toLowerCase()) : part);
  const fullName = parts.join(' ');
  return { fullName, firstName: parts[0] ?? '', lastName: parts.slice(1).join(' ') };
}

type StagehandObserveResult = { selector?: string; description?: string; method?: string; arguments?: string[] };
type StagehandClient = {
  init: () => Promise<void>;
  close: (opts?: { force?: boolean }) => Promise<void>;
  agent: (opts?: Record<string, unknown>) => {
    execute: (opts: Record<string, unknown>) => Promise<{
      success?: boolean;
      completed?: boolean;
      message?: string;
      actions?: Array<Record<string, unknown>>;
    }>;
  };
  // DOM layer (works with any text LLM incl. DeepSeek — no vision/CUA needed).
  page?: {
    observe: (instruction: string) => Promise<StagehandObserveResult[]>;
    act: (action: string | StagehandObserveResult) => Promise<{ success?: boolean }>;
    goto?: (url: string, opts?: Record<string, unknown>) => Promise<unknown>;
    url?: () => string;
  };
};

/**
 * DeepSeek-powered DOM assist: no vision, no CUA agent. Stagehand's observe/act run
 * over the page's accessibility tree (text) via DeepSeek to fill remaining required
 * fields and submit. Best-effort and additive — any failure just returns not-progressed
 * and the deterministic path/human handoff continues. (Single-page forms; multi-step
 * progress on the worker's own tab isn't shared with Stagehand's tab.)
 */
async function stagehandDomAssist(args: {
  stagehand: StagehandClient;
  page: Page;
  item: QueueItem;
  purpose: string;
}): Promise<{ attempted: boolean; progressed: boolean }> {
  const sh = args.stagehand;
  if (!sh.page) return { attempted: false, progressed: false };
  const v = stagehandVariables(args.item);
  const vars =
    `Kandidat: namn="${v.fullName?.value ?? ''}", förnamn="${v.firstName?.value ?? ''}", ` +
    `efternamn="${v.lastName?.value ?? ''}", e-post="${v.email?.value ?? ''}".`;
  const beforeUrl = args.page.url();
  try {
    await report(args.item.jobKey, 'DeepSeek DOM-assist', args.purpose);
    // Land Stagehand's tab on the same form (shared browser session/cookies).
    if (sh.page.goto) await sh.page.goto(args.page.url(), { waitUntil: 'domcontentloaded' }).catch(() => {});
    if (args.purpose !== 'submit') {
      const targets = await sh.page
        .observe(
          `Hitta ALLA tomma obligatoriska fält i jobbansökningsformuläret som ska fyllas i. ${vars} ` +
            'Svara Ja på frågor om man fyllt 18 år, har rätt att arbeta, och är införstådd i schemat. ' +
            'Kryssa obligatoriska samtyckes-/villkorsrutor. Gissa ALDRIG personnummer, referenser, betyg, ' +
            'datum, löneanspråk eller andra fakta som inte finns i variablerna.',
        )
        .catch(() => [] as StagehandObserveResult[]);
      for (const t of targets.slice(0, 25)) {
        await sh.page.act(t).catch(() => ({}));
      }
    }
    if (args.purpose === 'submit' || args.purpose === 'full_apply') {
      const submit = await sh.page
        .observe('Hitta knappen som skickar in jobbansökan (Skicka ansökan / Submit application / Send).')
        .catch(() => [] as StagehandObserveResult[]);
      if (submit[0]) await sh.page.act(submit[0]).catch(() => ({}));
    }
    await args.page.waitForTimeout(1500).catch(() => {});
    const nowUrl = sh.page.url ? sh.page.url() : beforeUrl;
    const progressed = nowUrl !== beforeUrl;
    await report(args.item.jobKey, progressed ? 'DeepSeek DOM-assist gick vidare' : 'DeepSeek DOM-assist klar');
    return { attempted: true, progressed };
  } catch (e) {
    await report(args.item.jobKey, 'DeepSeek DOM-assist fel', e instanceof Error ? e.message : String(e));
    return { attempted: true, progressed: false };
  }
}

async function createStagehandClient(session: Session | null, item: QueueItem): Promise<StagehandClient | null> {
  if (!STAGEHAND_ENABLED) return null;
  const useCloud = Boolean(session?.sessionId && BB_API_KEY);
  const localKey = item.stagehandLlm?.apiKey || STAGEHAND_LLM_API_KEY;
  // Cloud (Browserbase) OR local (attach to the worker's own Chromium via CDP + a
  // DeepSeek key to drive the DOM observe/act layer).
  if (!useCloud && !(stagehandLocalReady && localKey)) return null;
  try {
    ensureStagehandChromePath();
    const { Stagehand } = await import('@browserbasehq/stagehand');
    const logger = (line: { message?: string; category?: string }) => {
      if (line?.message && /error|warn|captcha|action/i.test(line.message)) {
        console.log(`[job ${item.jobKey}] stagehand: ${line.message}`);
      }
    };
    const stgModel = localKey ? stagehandDeepseekModel(item) : STAGEHAND_MODEL;
    const isVision = typeof stgModel === 'string' ? stgModel.includes('vl') : stgModel.modelName.includes('vl');
    let config: Record<string, unknown>;
    if (useCloud) {
      config = {
        env: 'BROWSERBASE',
        apiKey: BB_API_KEY,
        projectId: BB_PROJECT_ID || undefined,
        browserbaseSessionID: session!.sessionId,
        // Prefer the user's DeepSeek key (native "deepseek/<model>" route) over the
        // env-configured cloud model — see stagehandDeepseekModel for why no llmClient.
        model: stgModel,
        selfHeal: true,
        enableVisuals: isVision,
        waitForCaptchaSolves: true,
        keepAlive: true,
        disablePino: true,
        logger,
      };
    } else {
      // LOCAL: attach to the worker's own Chromium via CDP (shared cookies/session)
      // and drive the DOM observe/act layer with the user's DeepSeek model — native
      // v3 route, no custom llmClient (root AISdkClient lacks getLanguageModel).
      config = {
        env: 'LOCAL',
        model: stgModel,
        localBrowserLaunchOptions: { cdpUrl: `http://127.0.0.1:${STAGEHAND_CDP_PORT}` },
        selfHeal: true,
        enableVisuals: isVision,
        disablePino: true,
        logger,
      };
    }
    const stagehand = new Stagehand(config as unknown as ConstructorParameters<typeof Stagehand>[0]) as unknown as StagehandClient;
    await stagehand.init();
    return stagehand;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await report(item.jobKey, `${useCloud ? 'Browserbase' : 'Lokal'} Stagehand-assist kunde inte starta`, msg);
    return null;
  }
}

function stagehandVariables(item: QueueItem): Record<string, { value: string; description: string }> {
  const account = item.applyAccount;
  const email = account?.email?.trim() ?? '';
  const password = account?.password?.trim() ?? '';
  const phone = account?.phone?.trim() || item.applyProfile?.phone?.trim() || '';
  const { fullName, firstName, lastName } = splitName(account?.name, email);
  const variables: Record<string, { value: string; description: string }> = {
    jobTitle: { value: item.title, description: 'Job title being applied for' },
    company: { value: item.company, description: 'Company/employer name' },
    email: { value: email, description: 'Candidate email address to use in application forms and candidate accounts' },
    password: { value: password, description: 'Candidate account password only when a job portal requires login or account creation' },
    phone: { value: phone, description: 'Candidate phone number' },
    fullName: { value: fullName, description: 'Candidate full name' },
    firstName: { value: firstName, description: 'Candidate first/given name' },
    lastName: { value: lastName, description: 'Candidate last/family name' },
  };
  for (const [key, raw] of Object.entries(item.applyProfile ?? {})) {
    const value = String(raw || '').trim();
    if (!value || variables[key]) continue;
    variables[key] = { value, description: `Reusable candidate application info: ${key.replace(/_/g, ' ')}` };
  }
  for (const [key, raw] of Object.entries(item.transientAnswers ?? {})) {
    const value = String(raw || '').trim();
    if (!value || variables[key]) continue;
    variables[key] = { value, description: `One-time waitpoint answer for this application only: ${key.replace(/_/g, ' ')}` };
  }
  return variables;
}

/**
 * Literal candidate facts for the agent instruction. Everything here is
 * NON-secret (name/email/phone/profile answers) — inlining the real values
 * sidesteps %variable% substitution entirely, which live runs showed failing
 * ("Efternamn måste anges" while %lastName% never resolved). The password stays
 * a %password% variable so it never appears in prompts or logs.
 */
function stagehandFactsBlock(item: QueueItem): string {
  const lines = Object.entries(stagehandVariables(item))
    .filter(([key, v]) => key !== 'password' && String(v.value ?? '').trim())
    .map(([key, v]) => `- ${v.description || key}: ${String(v.value).trim()}`);
  if (lines.length === 0) return '';
  return `\nCandidate facts (use these EXACT literal values when filling fields — do not use %placeholders% for them):\n${lines.join('\n')}`;
}

async function stagehandAssist(args: {
  stagehand: StagehandClient | null;
  page: Page;
  item: QueueItem;
  purpose: 'find_form' | 'prepare_form' | 'fill_missing' | 'advance' | 'submit' | 'repair_after_submit' | 'full_apply';
  provider: string;
  detail?: string;
}): Promise<{ attempted: boolean; progressed: boolean; message?: string; actions?: number }> {
  if (!args.stagehand) return { attempted: false, progressed: false };
  // Local DeepSeek: no vision CUA agent — route to the DOM observe/act layer.
  if (stagehandLocalReady && args.stagehand.page) {
    return stagehandDomAssist({ stagehand: args.stagehand, page: args.page, item: args.item, purpose: args.purpose });
  }
  const beforeUrl = args.page.url();
  const beforeFields = await args.page
    .locator('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]')
    .count()
    .catch(() => 0);

  const purposeInstruction: Record<typeof args.purpose, string> = {
    find_form:
      'Find the real job application path on this page. Click Apply/Ansök/Send CV/Start application, follow popups if needed, and stop as soon as the actual application form, file upload, login/account page, or confirmation page is visible. Prefer email/manual application over social login. Do not click a final submit button.',
    prepare_form:
      'Inspect the full visible application form before submit. Fill any remaining safe fields using the provided variables, select neutral truthful options, accept required privacy/terms boxes, and scroll/reveal hidden sections if needed. Do not click final submit.',
    fill_missing:
      'Fill remaining visible application fields using the provided variables and truthful conservative answers. Accept required privacy/terms checkboxes, choose reasonable neutral dropdowns, and do not invent certifications, personal identity numbers, dates, references, or legal facts that are not present. Do not click final submit.',
    advance:
      'The current form step seems complete but normal selectors did not find the next action. Click the next/continue/save-and-continue action if it is clearly part of the application flow. Do not click final submit.',
    submit:
      'The application has submit authorization. Click the final submit/send application button only if it clearly sends this job application. Do not click unrelated navigation, social login, newsletter, or withdraw buttons.',
    repair_after_submit:
      'A submit attempt happened but the portal did not show a clear confirmation. Inspect visible validation errors and fix anything safe using the provided variables. If there is a clear final submit/send application button after repairs, click it. Stop on missing truthful facts, CAPTCHA, BankID, 2FA, or verification codes.',
    full_apply:
      'Take over the visible job application flow end-to-end from the current page. Fill every safe application field using the provided variables, upload/use already uploaded documents when present, accept required privacy/terms, continue through application steps, create or log in to candidate accounts when email/password fields are visible and credentials are provided, and click final submit/send application when the form is complete. Stop only for CAPTCHA not solved by Browserbase, BankID, 2FA, email/SMS verification codes, or missing truthful personal facts. Finish only when a portal confirmation/thank-you/received message is visible or when a hard blocker remains.',
  };
  const systemPrompt = [
    'You are the Browserbase Playground layer embedded inside a production job-application worker.',
    'Stay on the employer/job portal and complete the application flow as autonomously as possible.',
    'Use the provided variables for identity/account fields. Never fabricate unavailable truthful facts.',
    'Hard stop instead of guessing on BankID, 2FA, email verification codes, national ID/personnummer, references, or CAPTCHA that Browserbase has not solved.',
    'Never mark success yourself; the host worker verifies portal confirmation after your actions.',
  ].join(' ');

  try {
    await args.page.bringToFront().catch(() => {});
    await report(args.item.jobKey, 'Browserbase Playground-assist', `${args.provider} · ${args.purpose}${args.detail ? ` · ${args.detail}` : ''}`);
    // No model override here: the Stagehand constructor already carries the right
    // LLM (user's DeepSeek). Overriding with STAGEHAND_MODEL (openai/gpt-5) would
    // demand an OpenAI key this deployment doesn't have.
    const agent = args.stagehand.agent({
      mode: STAGEHAND_MODE,
      systemPrompt,
    });
    const result = await agent.execute({
      page: args.page,
      instruction: purposeInstruction[args.purpose],
      variables: stagehandVariables(args.item),
      maxSteps: args.purpose === 'full_apply' ? Math.max(STAGEHAND_MAX_STEPS, 16) : STAGEHAND_MAX_STEPS,
      toolTimeout: STAGEHAND_TOOL_TIMEOUT_MS,
      useSearch: false,
      highlightCursor: false,
    });
    await args.page.waitForLoadState('domcontentloaded', { timeout: 12_000 }).catch(() => {});
    await args.page.waitForTimeout(1200);
    const afterFields = await args.page
      .locator('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]')
      .count()
      .catch(() => 0);
    const progressed =
      args.page.url() !== beforeUrl ||
      afterFields > beforeFields ||
      Boolean(result.success || result.completed);
    await report(
      args.item.jobKey,
      progressed ? 'Playground-assist gjorde framsteg' : 'Playground-assist hittade inget nytt steg',
      `${result.actions?.length ?? 0} actions${result.message ? ` · ${String(result.message).slice(0, 180)}` : ''}`,
    );
    return { attempted: true, progressed, message: result.message, actions: result.actions?.length };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await report(args.item.jobKey, 'Playground-assist misslyckades', msg);
    return { attempted: true, progressed: false, message: msg };
  }
}

type StagehandOwnedPage = {
  goto: (url: string, opts?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeoutMs?: number }) => Promise<unknown>;
  url: () => string;
  title: () => Promise<string>;
  waitForLoadState: (state: 'load' | 'domcontentloaded' | 'networkidle', timeoutMs?: number) => Promise<void>;
  waitForTimeout: (ms: number) => Promise<void>;
  evaluate: <R = unknown, Arg = unknown>(fn: string | ((arg: Arg) => R | Promise<R>), arg?: Arg) => Promise<R>;
  screenshot: (opts?: Record<string, unknown>) => Promise<Buffer>;
};

type StagehandOwnedResult = {
  attempted: boolean;
  submitted: boolean;
  clickedSubmit?: boolean;
  reason?: string;
  capacityError?: boolean;
};

async function dismissCookieBanner(page: { evaluate(fn: string) : Promise<unknown> }): Promise<boolean> {
  // String evaluator: tsx/esbuild's __name wrapper breaks serialized closures in
  // the page (see extractFieldCandidates), which made this silently return false.
  const clicked = await page.evaluate(String.raw`(() => {
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const normalize = (value) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const choices = Array.from(document.querySelectorAll('button, [role="button"], input[type="button"]')).filter(visible);
    const labels = [
      'neka alla icke-nödvändiga cookies', 'reject non-essential cookies', 'only necessary cookies',
      'acceptera alla cookies', 'godkänn alla cookies', 'accept all cookies', 'accept all',
    ];
    for (const label of labels) {
      const button = choices.find((candidate) => normalize(candidate.textContent || candidate.getAttribute('value') || '').includes(label));
      if (!button) continue;
      button.click();
      return true;
    }
    return false;
  })()`).catch(() => false);
  return clicked === true;
}

type SkyvernRunStatus = 'created' | 'queued' | 'running' | 'timed_out' | 'failed' | 'terminated' | 'completed' | 'canceled';
type SkyvernRunResponse = {
  run_id?: string;
  status?: SkyvernRunStatus;
  output?: Record<string, unknown> | null;
  failure_reason?: string | null;
  app_url?: string | null;
  recording_url?: string | null;
  screenshot_urls?: string[] | null;
  browser_session_id?: string | null;
  browser_profile_id?: string | null;
  step_count?: number | null;
  errors?: unknown[] | null;
};
type SkyvernFallbackResult = {
  attempted: boolean;
  submitted: boolean;
  clickedSubmit?: boolean;
  reason?: string;
  runId?: string;
  appUrl?: string | null;
};

function localStagehandProfileDir(item: QueueItem): string {
  return path.join(USER_DATA_DIR, `${safeProfileKey(localProfileKey(item))}-stagehand`);
}

async function stopStagehandProfileBrowser(profileDir: string): Promise<void> {
  const pidFile = path.join(profileDir, 'chrome.pid');
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGTERM');
  } catch {
    // Missing/stale pid is expected after a clean Stagehand close.
  }
  if (pid > 1) {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        process.kill(pid, 0);
        await sleep(100);
      } catch {
        pid = 0;
        break;
      }
    }
    if (pid > 1) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ }
    }
  }
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'chrome.pid']) {
    try { fs.unlinkSync(path.join(profileDir, name)); } catch { /* already absent */ }
  }
}

function stagehandLocalKey(item: QueueItem): string {
  return item.stagehandLlm?.apiKey || STAGEHAND_LLM_API_KEY;
}

/**
 * Stagehand v3 model config for the user's DeepSeek key. IMPORTANT: do NOT pass a
 * custom llmClient — the package root exports the legacy AISdkClient (only
 * createChatCompletion), and the v3 agent requires getLanguageModel(), which is why
 * agent runs died with MissingLLMConfigurationError. The native "deepseek/<model>"
 * route makes Stagehand build its own v3 client via @ai-sdk/deepseek internally.
 */
function stagehandDeepseekModel(item: QueueItem): { modelName: string; apiKey: string; baseURL?: string } {
  const raw = item.stagehandLlm?.model || STAGEHAND_LOCAL_MODEL;
  if (item.stagehandLlm?.provider === 'google' || raw.startsWith('google/')) {
    return {
      modelName: raw.startsWith('google/') ? raw : `google/${raw}`,
      apiKey: stagehandLocalKey(item),
    };
  }
  if (item.stagehandLlm?.provider === 'openrouter' || raw.startsWith('qwen/') || raw.startsWith('deepseek/')) {
    // Stagehand reads the FIRST path segment as the aiSDK provider, and "qwen"
    // is not one ("qwen is not currently supported for aiSDK"). Route through
    // the deepseek provider (plain Chat Completions honoring baseURL) and keep
    // the full OpenRouter model id — e.g. deepseek/qwen/qwen3-vl-8b-instruct —
    // so OpenRouter still receives "qwen/…" as the model.
    return {
      modelName: raw.startsWith('deepseek/') ? raw : `deepseek/${raw}`,
      apiKey: stagehandLocalKey(item),
      baseURL: item.stagehandLlm?.baseUrl || 'https://openrouter.ai/api/v1',
    };
  }
  // IMPORTANT: always route through the "deepseek/" provider — including Qwen
  // (DashScope). Stagehand instantiates "openai/..." via @ai-sdk/openai whose
  // default is the OpenAI *Responses* API, which DashScope's compatible-mode
  // does not implement → every call died with "Bad Request". @ai-sdk/deepseek is
  // plain Chat Completions and honors baseURL, so deepseek/<qwen-model> against
  // the DashScope baseURL works for any OpenAI-compatible endpoint.
  return {
    modelName: raw.includes('/') ? raw : `deepseek/${raw}`,
    apiKey: stagehandLocalKey(item),
    baseURL: item.stagehandLlm?.baseUrl || STAGEHAND_LLM_BASE_URL,
  };
}

async function visibleValidationErrorsStagehand(page: StagehandOwnedPage): Promise<string[]> {
  await ensurePageNameShim(page);
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const selectors = [
      '.wpcf7-not-valid-tip',
      '.wpcf7 form.invalid .wpcf7-response-output',
      '.elementor-message-danger',
      '.wpforms-error',
      '.gfield_validation_message',
      '.validation_message',
      '.error',
      '[class*="error" i]',
      '[class*="invalid" i]',
      '[class*="critical" i]',
      '[data-error]',
      '.invalid-feedback',
      '[role="alert"]',
      '[aria-invalid="true"]',
    ];
    const errors = new Set<string>();
    for (const selector of selectors) {
      for (const node of Array.from(document.querySelectorAll(selector))) {
        if (!visible(node)) continue;
        const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (text && /(required|obligator|måste|saknas|invalid|fel|error|valid|fyll|ange|required field|not valid)/i.test(text)) {
          errors.add(text.slice(0, 220));
        }
      }
    }
    for (const el of Array.from(document.querySelectorAll('input, textarea, select')) as Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) {
      if (!visible(el) || !('validationMessage' in el) || !el.validationMessage) continue;
      errors.add(el.validationMessage.slice(0, 220));
    }
    return Array.from(errors).slice(0, 8);
  }).catch(() => []);
}

async function countFillableFieldsStagehand(page: StagehandOwnedPage): Promise<number> {
  await ensurePageNameShim(page);
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    return Array.from(document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]'))
      .filter((el) => visible(el)).length;
  }).catch(() => 1);
}

async function stagehandPageStillNeedsWork(page: StagehandOwnedPage): Promise<boolean> {
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const fields = Array.from(document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]'))
      .filter((el) => visible(el));
    const actions = Array.from(document.querySelectorAll('button, a, input[type=submit], input[type=button], [role=button]'))
      .filter((el) => visible(el))
      .map((el) => `${el.textContent || ''} ${(el as HTMLInputElement).value || ''} ${el.getAttribute('aria-label') || ''}`.replace(/\s+/g, ' ').trim())
      .filter((label) => /(skapa|registrera|logga in|sign in|login|create|continue|fortsätt|nästa|next|skicka|submit|ansök|apply|spara profil)/i.test(label))
      .filter((label) => !/(avbryt|cancel|tillbaka|back|withdraw)/i.test(label));
    return fields.length > 0 || actions.length > 0;
  }).catch(() => false);
}

async function verifySubmittedStagehand(page: StagehandOwnedPage, beforeUrl: string): Promise<boolean> {
  await ensurePageNameShim(page);
  const deadline = Date.now() + 18_000;
  while (Date.now() < deadline) {
    const url = page.url();
    // URL tokens must be CONFIRMATION-specific. "application"/"klar"/"complete" match
    // plain form URLs (ApplicationForm.aspx marked BILIA applied without submitting).
    if (url !== beforeUrl && /thank|tack\b|success|received|confirmation|submitted/i.test(url)) return true;
    const text = await page.evaluate(() => document.body?.innerText?.replace(/\s+/g, ' ').slice(0, 6000) || '').catch(() => '');
    if (/(tack för din ansökan|tack för att du ansökte|tack.*vi (har )?(tagit emot|mottagit)|ansökan (har )?(skickats|mottagits|registrerats|tagits emot)|din ansökan är (skickad|mottagen|registrerad)|vi har (tagit emot|mottagit) din ansökan|bekräftelse.*ansökan|thank you for (your )?appl|thanks for applying|application (was )?(received|submitted|sent|complete)|your application has been|we('|’)ve received your application|we have received your application)/i.test(String(text))) {
      return true;
    }
    const selectorHit = await page.evaluate(() => {
      const visible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      return [
        '.wpcf7-mail-sent-ok',
        '.wpcf7 form.sent .wpcf7-response-output',
        '.elementor-message-success',
        '.wpforms-confirmation-container-full',
        '.wpforms-confirmation-scroll',
        '.gform_confirmation_message',
        '.ff-message-success',
        '.frm_message',
        '.success',
        '.submitted',
        '[data-testid*="success" i]',
        '[class*="success" i]',
        '[role="status"]',
        '[aria-live]',
      ].some((selector) => Array.from(document.querySelectorAll(selector))
        .some((node) => visible(node) && /(tack|thank|sent|success|mottag|skick|received|confirmation|klart|done)/i.test(node.textContent || '')));
    }).catch(() => false);
    if (selectorHit) return true;
    await page.waitForTimeout(1000);
  }
  return false;
}

async function softSubmitSuccessStagehand(page: StagehandOwnedPage): Promise<boolean> {
  if ((await visibleValidationErrorsStagehand(page)).length > 0) return false;
  return (await countFillableFieldsStagehand(page)) === 0;
}

async function repairAndSubmitStagehandPage(page: StagehandOwnedPage, item: QueueItem): Promise<{ changed: number; clickedSubmit: boolean }> {
  const account = item.applyAccount;
  const email = account?.email?.trim() ?? '';
  const phoneRaw = account?.phone?.trim() || item.applyProfile?.phone?.trim() || '';
  const phone = phoneRaw.replace(/^\+46/, '0').replace(/[^\d+]/g, '');
  const { fullName, firstName, lastName } = splitName(account?.name, email);
  const profile = item.applyProfile ?? {};
  return page.evaluate((data) => {
    const norm = (value: string) => (value || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const labelFor = (el: Element) => {
      const e = el as HTMLInputElement;
      return [
        e.getAttribute('aria-label') || '',
        e.getAttribute('placeholder') || '',
        e.getAttribute('title') || '',
        e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '',
        text(e.closest('label')),
        text(e.closest('.field, .form-group, .form-field, .form-row, fieldset, div')),
        e.name || e.id || '',
      ].filter(Boolean).join(' ').slice(0, 220);
    };
    const setValue = (el: Element, value: string) => {
      if (!value) return false;
      const editable = el as HTMLElement;
      if (editable.getAttribute('contenteditable') === 'true') {
        if (editable.textContent?.trim() === value) return false;
        editable.focus();
        editable.textContent = value;
      } else {
        const input = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
        if ('value' in input && String(input.value || '').trim() === value) return false;
        const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter && !(input instanceof HTMLSelectElement)) setter.call(input, value);
        else input.value = value;
        (input as HTMLElement).focus?.();
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      return true;
    };
    const answerFor = (label: string, tag: string, type: string) => {
      const l = norm(label);
      if (data.email && (type === 'email' || /e-?post|email|mailadress|mail\b/.test(l))) return data.email;
      if (data.firstName && /förnamn|fornamn|first name|given name/.test(l)) return data.firstName;
      if (data.lastName && /efternamn|last name|surname|family name/.test(l)) return data.lastName;
      if (data.fullName && /(^|\b)(namn|name|fullständigt namn|fullstandigt namn|full name)\b/.test(l) && !/förnamn|fornamn|efternamn|first|last|surname/.test(l)) return data.fullName;
      if (data.phone && (type === 'tel' || /telefon|phone|mobil/.test(l))) return data.phone;
      for (const [key, value] of Object.entries(data.profile)) {
        if (!value) continue;
        const words = norm(key.replace(/_/g, ' '));
        if (words.length > 2 && l.includes(words)) return String(value);
      }
      if (/salary|lön|lon|ersättning|compensation|pay expectation/.test(l)) return 'Enligt kollektivavtal eller enligt överenskommelse';
      if (/start|available|availability|tillgänglig|tillganglig|börja|borja|notice|uppsägning|uppsagning/.test(l)) return 'Omgående eller enligt överenskommelse';
      if (/source|heard|hittade|kanal|referrer|var såg|var sag/.test(l)) return 'Arbetsförmedlingen / Platsbanken';
      if (/language|språk|sprak/.test(l)) return 'Svenska och engelska';
      if (/work authorization|right to work|arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta/.test(l)) return 'Ja';
      if (tag === 'textarea' && /motivation|cover letter|personligt brev|why|varför|varfor|beskriv|describe|summary/.test(l)) {
        return 'Jag är intresserad av rollen och kan bidra med servicekänsla, ansvarstagande och snabb inlärning. Se även bifogat CV och personligt brev.';
      }
      return '';
    };
    let changed = 0;
    for (const el of Array.from(document.querySelectorAll('input, textarea, [contenteditable="true"]')) as Element[]) {
      if (!visible(el)) continue;
      const input = el as HTMLInputElement;
      const type = (input.type || el.tagName).toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'file', 'checkbox', 'radio', 'password'].includes(type)) continue;
      const answer = answerFor(labelFor(el), el.tagName.toLowerCase(), type);
      if (answer && setValue(el, answer)) changed++;
    }
    for (const select of Array.from(document.querySelectorAll('select')) as HTMLSelectElement[]) {
      if (!visible(select) || select.disabled) continue;
      if (select.value && !/^(choose|select|välj|--)/i.test(select.selectedOptions[0]?.textContent || '')) continue;
      const label = norm(labelFor(select));
      const options = Array.from(select.options).filter((o) => o.value && !o.disabled && !/^(choose|select|välj|--)/i.test(o.text || o.value));
      const option =
        options.find((o) => /sverige|sweden|svenska|swedish|arbetsförmedlingen|arbetsformedlingen|platsbanken/i.test(`${o.text} ${o.value}`)) ||
        (/(hänvisats|referred|anställd|employee|körkort|driver|license|criminal|belastning|record)/.test(label)
          ? options.find((o) => /nej|no|not|saknar/i.test(`${o.text} ${o.value}`))
          : options.find((o) => /ja|yes|accept|agree|godkänner|0|omgående/i.test(`${o.text} ${o.value}`))) ||
        options.find((o) => /other|annat|övrigt/i.test(`${o.text} ${o.value}`));
      if (!option) continue;
      select.value = option.value;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      changed++;
    }
    for (const box of Array.from(document.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[]) {
      if (!visible(box) || box.disabled || box.checked) continue;
      const label = norm(labelFor(box));
      if (/newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/.test(label)) continue;
      if (box.required || box.getAttribute('aria-required') === 'true' || /terms|privacy|gdpr|consent|villkor|integritet|personuppgift|samtycke|policy/.test(label)) {
        box.checked = true;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.dispatchEvent(new Event('change', { bubbles: true }));
        changed++;
      }
    }
    const buttons = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]')) as HTMLElement[];
    const submit = buttons.find((button) => visible(button) && /(skicka in|skicka ansökan|submit application|send application|slutför ansökan|complete application|send)$/i.test(norm(button.textContent || button.getAttribute('value') || button.getAttribute('aria-label') || '')));
    if (submit) {
      submit.scrollIntoView({ block: 'center', inline: 'center' });
      submit.click();
      return { changed, clickedSubmit: true };
    }
    return { changed, clickedSubmit: false };
  }, { email, phone, fullName, firstName, lastName, profile }).catch(() => ({ changed: 0, clickedSubmit: false }));
}

async function captureStagehand(page: StagehandOwnedPage, extra?: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ensurePageNameShim(page);
  const diag: Record<string, unknown> = { ...(extra ?? {}) };
  try { diag.url = page.url(); } catch { /* ignore */ }
  try { diag.title = await page.title(); } catch { /* ignore */ }
  try {
    const text = await page.evaluate(() => document.body?.innerText || '');
    diag.domText = String(text).replace(/\s+/g, ' ').slice(0, 3000);
  } catch { /* ignore */ }
  try {
    const buf = await page.screenshot({ type: 'jpeg', quality: 40 });
    if (buf.length < 400_000) diag.screenshot = `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch { /* ignore */ }
  return diag;
}

async function markSubmittedByWorker(item: QueueItem, provider: string, stageReport: StageReport[], phase: string, externalRef: string, step: string): Promise<void> {
  noteSubmit(); // count real submits toward the daily discreet cap
  await api('/api/worker/submitted', {
    method: 'POST',
    body: JSON.stringify({ jobKey: item.jobKey, externalRef }),
  });
  await reportTask(item, 'SUBMITTED_VERIFIED', phase, {
    provider,
    stageReport,
  });
  await report(item.jobKey, step, externalRef);
}

async function skyvernFetch<T>(pathPart: string, init?: RequestInit): Promise<T> {
  // Reads (status polls, cancel) retry through transient 5xx/network hiccups — a
  // single 504 must not orphan a live cloud run. Run-CREATION (POST /run/tasks) is
  // never auto-retried: a duplicate create means a duplicate application.
  const isCreate = /\/run\//.test(pathPart) && (init?.method ?? 'GET').toUpperCase() === 'POST' && !/\/cancel$/.test(pathPart);
  const maxAttempts = isCreate ? 1 : 3;
  let lastError: Error = new Error('skyvern_fetch_failed');
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(`${SKYVERN_BASE_URL}${pathPart}`, {
        ...init,
        signal: AbortSignal.timeout(90_000),
        headers: {
          ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
          'x-api-key': SKYVERN_API_KEY,
          ...(init?.headers ?? {}),
        },
      });
      const json = (await res.json().catch(() => ({}))) as T & { detail?: string; message?: string; error?: string };
      if (!res.ok) {
        const err = new Error(json.error || json.message || json.detail || `Skyvern ${pathPart} failed (${res.status})`);
        if (res.status >= 500 && attempt < maxAttempts) {
          lastError = err;
          await sleep(2000 * attempt);
          continue;
        }
        throw err;
      }
      return json;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt >= maxAttempts || /failed \(4\d\d\)/.test(lastError.message)) throw lastError;
      await sleep(2000 * attempt);
    }
  }
  throw lastError;
}

function runDockerCompose(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(DOCKER_BIN, ['compose', '-f', SKYVERN_COMPOSE_FILE, ...args], {
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`docker compose exited ${code}`)));
  });
}

async function ensureLocalSkyvern(): Promise<void> {
  if (!SKYVERN_LOCAL_MANAGED) return;
  if (skyvernIdleTimer) {
    clearTimeout(skyvernIdleTimer);
    skyvernIdleTimer = null;
  }
  const heartbeat = `${SKYVERN_BASE_URL}/api/v1/heartbeat`;
  if ((await fetch(heartbeat, { signal: AbortSignal.timeout(2500) }).catch(() => null))?.ok) return;
  console.log(`[${stamp()}] [resources] Startar lokal Skyvern-vision vid behov.`);
  await runDockerCompose(['up', '-d', 'postgres', 'skyvern']);
  const deadline = Date.now() + 3 * 60 * 1000;
  while (Date.now() < deadline) {
    const response = await fetch(heartbeat, { signal: AbortSignal.timeout(3000) }).catch(() => null);
    if (response?.ok) return;
    await sleep(3000);
  }
  throw new Error('Local Skyvern did not become healthy within 180 seconds');
}

function scheduleLocalSkyvernShutdown(): void {
  if (!SKYVERN_LOCAL_MANAGED) return;
  if (skyvernIdleTimer) clearTimeout(skyvernIdleTimer);
  skyvernIdleTimer = setTimeout(() => {
    skyvernIdleTimer = null;
    void runDockerCompose(['stop', 'skyvern-ui', 'skyvern', 'postgres'])
      .then(() => console.log(`[${stamp()}] [resources] Lokal Skyvern stoppad efter inaktivitet.`))
      .catch((error) => console.log(`[${stamp()}] [resources] Kunde inte stoppa Skyvern: ${error instanceof Error ? error.message : error}`));
  }, Math.max(60_000, SKYVERN_LOCAL_IDLE_MS));
}

/** Signed, short-lived public CV link (validated by /api/cv-public with the same
 *  WORKER_SECRET HMAC). Self-hosted Skyvern can't take file uploads (its
 *  /upload_file storage is cloud-only), but its upload ACTION downloads from a
 *  URL in the prompt — so hand it this link instead. */
function signedCvUrl(jobKey: string): string {
  const exp = Math.floor(Date.now() / 1000) + 2 * 60 * 60;
  const sig = crypto.createHmac('sha256', WORKER_SECRET).update(`${jobKey}.${exp}`).digest('hex');
  return `${APP_URL}/api/cv-public?jobKey=${encodeURIComponent(jobKey)}&exp=${exp}&sig=${sig}`;
}

async function uploadCvToSkyvern(jobKey: string): Promise<{ s3Uri?: string; presignedUrl?: string; filename?: string } | null> {
  if (!SKYVERN_ENABLED) return null;
  const cv = await fetchCvFile(jobKey);
  if (!cv) return null;
  try {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(cv.buf)], { type: cv.mime }), cv.filename);
    const uploaded = await skyvernFetch<{ s3_uri?: string; presigned_url?: string }>('/v1/upload_file', {
      method: 'POST',
      body: form,
    });
    return { s3Uri: uploaded.s3_uri, presignedUrl: uploaded.presigned_url, filename: cv.filename };
  } catch {
    // Self-host: no cloud storage (NotImplementedError). Give Skyvern a signed
    // public link instead — its upload action downloads from the URL at fill time.
    return { presignedUrl: signedCvUrl(jobKey), filename: cv.filename };
  }
}

function skyvernPrompt(args: {
  item: QueueItem;
  provider: string;
  reason: string;
  cv?: { s3Uri?: string; presignedUrl?: string; filename?: string } | null;
}): string {
  const vars = Object.entries(stagehandVariables(args.item))
    .map(([key, val]) => `${key}: ${String(val.value ?? '')}`)
    .filter((line) => !/password:\s*$/i.test(line))
    .join('\n');
  const passwordHint = args.item.applyAccount?.password
    ? 'A candidate account password is provided in the variables as password. Use it only for portal login/signup fields.'
    : 'No candidate account password is available; do not create an account if a password is required.';
  const cvHint = args.cv?.presignedUrl || args.cv?.s3Uri
    ? `If the application asks for a CV/resume upload, use this uploaded CV file (${args.cv.filename ?? 'CV'}): ${args.cv.presignedUrl ?? args.cv.s3Uri}`
    : 'No CV file reference is available in this fallback. If a CV upload is strictly required and not already present, stop and report cv_required.';
  return [
    `You are completing a real job application for "${args.item.title}" at "${args.item.company}".`,
    `Starting URL: ${normalizeApplyUrl(args.item.applyUrl)}`,
    `Provider guess: ${args.provider}. Fallback reason from host worker: ${args.reason}.`,
    '',
    'Goal:',
    'Complete the application end-to-end as autonomously as possible: find the real application form, fill all required fields, create/login to candidate accounts when possible, upload the CV when required and available, accept required privacy/terms consent, continue through all steps, and click the final submit/send application button when complete.',
    '',
    'Candidate variables and reusable profile facts:',
    vars || '(none)',
    passwordHint,
    cvHint,
    '',
    'Important rules:',
    '- Use only provided candidate facts for identity/profile fields. Do not invent national ID/personnummer, degrees, licenses, references, work history, BankID, 2FA, email codes, or legal facts.',
    '- It is OK to use conservative standard answers for non-factual workflow fields: availability "omgående/enligt överenskommelse", salary "enligt överenskommelse", source "Arbetsförmedlingen/Platsbanken", required consent yes.',
    '- If CAPTCHA appears, use Skyvern built-in handling if available. If it cannot be solved, stop and report captcha_blocked.',
    '- If BankID, 2FA, SMS/email code, or unavailable truthful information is required, stop and report the blocker.',
    '- Do not stop just because one button/path fails. Try visible alternatives such as Ansök, Skicka ansökan, Apply, Start application, Continue, Next, Fortsätt.',
    '- After clicking final submit, wait for a thank-you/received/submitted confirmation page or text.',
    '',
    'Return structured output matching the schema. Set submitted=true only when a real portal/employer confirmation is visible. Set clicked_submit=true if you clicked a final submit but could not verify confirmation.',
  ].join('\n');
}

function skyvernOutputSubmitted(output: Record<string, unknown> | null | undefined): boolean {
  if (!output) return false;
  const submitted = output.submitted;
  const confirmation = String(output.confirmation_text ?? output.confirmation ?? '').trim();
  return submitted === true && /(tack|thank|received|submitted|skickad|mottagen|registrerad|tagit emot|confirmation|bekräft)/i.test(confirmation);
}

function skyvernOutputClickedSubmit(output: Record<string, unknown> | null | undefined): boolean {
  if (!output) return false;
  return output.clicked_submit === true || output.clickedSubmit === true;
}

// Credit guard: task retries re-enter the chain and were creating a fresh Skyvern
// cloud run per attempt (×5 per job). One run per job per window is enough — the
// outcome of the first run doesn't change because we ask again 20 minutes later.
const skyvernRunsByJob = new Map<string, number>();
const SKYVERN_MIN_RERUN_MS = Number(process.env.SKYVERN_MIN_RERUN_MS ?? String(6 * 60 * 60 * 1000));
let skyvernGlobalCooldownUntil = 0;
let stagehandGlobalCooldownUntil = 0;

// Daily free-tier quotas don't recover in minutes — a short cooldown just burns
// the whole queue against a wall that stands until the provider's daily reset.
function llmCapacityCooldownMs(message: string): number {
  if (/per.?day|daily|free_tier_requests|insufficient balance|accessdenied\.unpurchased/i.test(message)) return 6 * 60 * 60 * 1000;
  return 15 * 60 * 1000;
}

function isLlmCapacityError(message: string): boolean {
  return /429|402|503|quota|rate.?limit|resource_exhausted|service.?unavailable|high demand|insufficient balance|accessdenied\.unpurchased/i.test(message);
}

async function runSkyvernFallback(args: {
  item: QueueItem;
  provider: string;
  stageReport: StageReport[];
  reason: string;
}): Promise<SkyvernFallbackResult> {
  if (!SKYVERN_ENABLED) {
    return { attempted: false, submitted: false, reason: 'skyvern_disabled' };
  }
  if (Date.now() < skyvernGlobalCooldownUntil) {
    return { attempted: false, submitted: false, reason: `skyvern_rate_limit_cooldown_until_${new Date(skyvernGlobalCooldownUntil).toISOString()}` };
  }
  // Both memory (fast) and the DB-backed timestamp (survives worker deploys).
  const persisted = args.item.skyvernLastRunAt ? Date.parse(args.item.skyvernLastRunAt) : 0;
  const lastRun = Math.max(skyvernRunsByJob.get(args.item.jobKey) ?? 0, Number.isFinite(persisted) ? persisted : 0);
  if (lastRun && Date.now() - lastRun < SKYVERN_MIN_RERUN_MS) {
    await report(args.item.jobKey, 'Skyvern hoppas över', `Kördes redan för ${Math.round((Date.now() - lastRun) / 60000)} min sedan — sparar krediter, ingen ny molnkörning för samma jobb.`);
    return { attempted: false, submitted: false, reason: 'skyvern_recent_run_skipped' };
  }
  skyvernRunsByJob.set(args.item.jobKey, Date.now());
  const provider = args.provider || providerForUrl(args.item.applyUrl);
  try {
    await ensureLocalSkyvern();
    await report(args.item.jobKey, 'Skyvern fallback startar', `${provider} · ${args.reason}`);
    let cv: { s3Uri?: string; presignedUrl?: string; filename?: string } | null = null;
    try {
      cv = await uploadCvToSkyvern(args.item.jobKey);
      if (cv) await report(args.item.jobKey, 'Skyvern fick CV-fil', cv.filename ?? cv.presignedUrl ?? cv.s3Uri);
    } catch (error) {
      await report(args.item.jobKey, 'Skyvern CV-uppladdning hoppades över', error instanceof Error ? error.message : String(error));
    }
    const run = await skyvernFetch<SkyvernRunResponse>('/v1/run/tasks', {
      method: 'POST',
      body: JSON.stringify({
        prompt: skyvernPrompt({ item: args.item, provider, reason: args.reason, cv }),
        url: normalizeApplyUrl(args.item.applyUrl),
        engine: SKYVERN_ENGINE,
        title: `Nexus apply fallback: ${args.item.title} · ${args.item.company}`.slice(0, 180),
        // Cloud uses residential proxies; a self-hosted Skyvern usually has none,
        // so allow disabling by setting SKYVERN_PROXY_LOCATION empty (omit the key).
        ...(SKYVERN_PROXY_LOCATION ? { proxy_location: SKYVERN_PROXY_LOCATION } : {}),
        max_steps: SKYVERN_MAX_STEPS,
        run_with: 'agent',
        include_action_history_in_verification: true,
        max_screenshot_scrolls: 3,
        data_extraction_schema: {
          type: 'object',
          properties: {
            submitted: { type: 'boolean' },
            clicked_submit: { type: 'boolean' },
            confirmation_text: { type: 'string' },
            final_url: { type: 'string' },
            blocker: { type: 'string' },
            fields_filled: { type: 'array', items: { type: 'string' } },
            files_uploaded: { type: 'array', items: { type: 'string' } },
            account_created_or_logged_in: { type: 'boolean' },
            notes: { type: 'string' },
          },
          required: ['submitted', 'clicked_submit', 'confirmation_text', 'blocker'],
        },
        error_code_mapping: {
          captcha_blocked: 'CAPTCHA could not be solved by Skyvern',
          bankid_required: 'BankID is required',
          verification_code_required: 'SMS/email/2FA verification code is required',
          missing_truthful_info: 'The form requires truthful candidate information that was not provided',
          cv_required: 'A CV upload is required but no file was available',
        },
      }),
    });
    const runId = run.run_id;
    if (!runId) throw new Error('Skyvern did not return run_id');
    await report(args.item.jobKey, 'Skyvern run skapad', `${runId}${run.app_url ? ` · ${run.app_url}` : ''}`);
    let current = run;
    const terminal = new Set<SkyvernRunStatus>(['completed', 'failed', 'terminated', 'timed_out', 'canceled']);
    const deadline = Date.now() + SKYVERN_TIMEOUT_MS;
    // Resource frugality: a 20-min run at 5s polls was ~240 Vercel calls + DB writes
    // per job. Report ONLY on status change, plus a 3-min heartbeat for the lease.
    let lastReported = '';
    let lastHeartbeat = Date.now();
    while (Date.now() < deadline && current.status && !terminal.has(current.status)) {
      await sleep(SKYVERN_POLL_MS);
      try {
        current = await skyvernFetch<SkyvernRunResponse>(`/v1/runs/${encodeURIComponent(runId)}`, { method: 'GET' });
      } catch (pollError) {
        // A failed poll is NOT a failed run — the cloud browser keeps working.
        // Keep the last known status and try again until the deadline.
        console.log(`[job ${args.item.jobKey}] skyvern poll error (tolerated): ${pollError instanceof Error ? pollError.message : pollError}`);
        continue;
      }
      const statusNow = String(current.status ?? 'unknown');
      if (statusNow !== lastReported || Date.now() - lastHeartbeat > 3 * 60 * 1000) {
        lastReported = statusNow;
        lastHeartbeat = Date.now();
        await reportTask(args.item, 'BROWSER_RUNNING', 'SKYVERN_RUNNING', {
          provider,
          stageReport: args.stageReport,
          lastError: `Skyvern ${statusNow}${current.app_url ? ` · ${current.app_url}` : ''}`,
        });
      }
    }
    if (!current.status || !terminal.has(current.status)) {
      // Duplicate-apply guard: the cloud run is still driving the same form. CANCEL
      // it and confirm before returning — otherwise the local chain and Skyvern's
      // browser would both submit this application.
      let cancelConfirmed = false;
      try {
        await skyvernFetch(`/v1/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
        for (let i = 0; i < 6 && !cancelConfirmed; i++) {
          await sleep(2000);
          current = await skyvernFetch<SkyvernRunResponse>(`/v1/runs/${encodeURIComponent(runId)}`, { method: 'GET' });
          cancelConfirmed = Boolean(current.status && terminal.has(current.status));
        }
      } catch {
        cancelConfirmed = false;
      }
      // If the cancel landed on a run that actually finished submitting, honor it.
      if (current.status === 'completed' && skyvernOutputSubmitted(current.output)) {
        const ref = String(current.output?.final_url || current.app_url || runId);
        await markSubmittedByWorker(args.item, provider, args.stageReport, 'SUBMITTED_VERIFIED_SKYVERN', ref, 'Skickade ansökan (bekräftad via Skyvern)');
        return { attempted: true, submitted: true, runId, appUrl: current.app_url };
      }
      await deadLetter(args.item.jobKey, 'skyvern_timeout', `Skyvern did not finish within ${SKYVERN_TIMEOUT_MS}ms (cancel ${cancelConfirmed ? 'confirmed' : 'UNCONFIRMED'})`, {
        runId,
        appUrl: current.app_url,
        status: current.status,
      });
      if (!cancelConfirmed) {
        // Could not prove the cloud run stopped — park the task instead of letting
        // the caller fall through to a local re-apply on the same form.
        await reportTask(args.item, 'SUBMIT_UNVERIFIED', 'SKYVERN_TIMEOUT_CANCEL_UNCONFIRMED', {
          provider,
          stageReport: args.stageReport,
          lastError: `Skyvern run ${runId} still in flight; parked to avoid a duplicate application`,
        });
        await report(args.item.jobKey, 'Skyvern-run kunde inte bekräftas stoppad', 'Jobbet parkeras för att undvika dubbelansökan.');
        return { attempted: true, submitted: false, clickedSubmit: true, runId, appUrl: current.app_url, reason: 'skyvern_cancel_unconfirmed' };
      }
      return { attempted: true, submitted: false, runId, appUrl: current.app_url, reason: 'skyvern_timeout_canceled' };
    }
    const submitted = skyvernOutputSubmitted(current.output);
    const clickedSubmit = skyvernOutputClickedSubmit(current.output);
    const externalRef = String(current.output?.final_url || current.app_url || current.recording_url || runId);
    if (current.status === 'completed' && submitted) {
      await markSubmittedByWorker(
        args.item,
        provider,
        args.stageReport,
        'SUBMITTED_VERIFIED_SKYVERN',
        externalRef,
        'Skickade ansökan (bekräftad via Skyvern)',
      );
      return { attempted: true, submitted: true, clickedSubmit, runId, appUrl: current.app_url };
    }
    const reason =
      String(current.output?.blocker || current.failure_reason || current.errors?.[0] || `Skyvern ${current.status}`).slice(0, 400);
    await deadLetter(args.item.jobKey, 'skyvern_fallback_not_verified', reason, {
      runId,
      appUrl: current.app_url,
      recordingUrl: current.recording_url,
      screenshotUrls: current.screenshot_urls,
      status: current.status,
      output: current.output,
      failureReason: current.failure_reason,
      errors: current.errors,
      stepCount: current.step_count,
    });
    if (isLlmCapacityError(reason)) {
      skyvernGlobalCooldownUntil = Date.now() + llmCapacityCooldownMs(reason);
      await report(args.item.jobKey, 'Skyvern pausad efter modellkvot', `Fallback-motorn pausar till ${new Date(skyvernGlobalCooldownUntil).toISOString()}.`);
    }
    if (clickedSubmit) {
      await api('/api/worker/unverified-submission', {
        method: 'POST',
        body: JSON.stringify({
          jobKey: args.item.jobKey,
          externalRef,
          reason: `Skyvern clicked submit but did not verify portal confirmation: ${reason}`,
        }),
      }).catch(() => {});
      await reportTask(args.item, 'SUBMIT_UNVERIFIED', 'SKYVERN_SUBMIT_UNVERIFIED', {
        provider,
        stageReport: args.stageReport,
        lastError: reason,
      });
      await report(args.item.jobKey, 'Skyvern klickade submit men verifierade inte', reason);
    } else {
      await report(args.item.jobKey, 'Skyvern kunde inte slutföra', reason);
    }
    return { attempted: true, submitted: false, clickedSubmit, runId, appUrl: current.app_url, reason };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isLlmCapacityError(message)) {
      skyvernGlobalCooldownUntil = Date.now() + llmCapacityCooldownMs(message);
    }
    await report(args.item.jobKey, 'Skyvern fallback misslyckades', message);
    await deadLetter(args.item.jobKey, 'skyvern_fallback_error', message, {
      applyUrl: args.item.applyUrl,
      provider,
      stageReport: args.stageReport,
    });
    return { attempted: true, submitted: false, reason: message };
  } finally {
    scheduleLocalSkyvernShutdown();
  }
}

async function runLocalStagehandOwnedFullApply(args: {
  item: QueueItem;
  provider: string;
  stageReport: StageReport[];
  reason: string;
}): Promise<StagehandOwnedResult> {
  if (!STAGEHAND_ENABLED || !STAGEHAND_LOCAL || !STAGEHAND_LOCAL_OWNED) {
    await report(args.item.jobKey, 'Lokal Stagehand ej aktiv', 'STAGEHAND_ENABLED/STAGEHAND_LOCAL/STAGEHAND_LOCAL_OWNED är avstängt.');
    return { attempted: false, submitted: false, reason: 'stagehand_local_owned_disabled' };
  }
  if (Date.now() < stagehandGlobalCooldownUntil) {
    return {
      attempted: false,
      submitted: false,
      reason: `stagehand_model_cooldown_until_${new Date(stagehandGlobalCooldownUntil).toISOString()}`,
    };
  }
  const localKey = stagehandLocalKey(args.item);
  if (!localKey) {
    await report(args.item.jobKey, 'Lokal Stagehand saknar LLM-nyckel', 'Spara DeepSeek-nyckel i appen eller sätt STAGEHAND_LLM_API_KEY i Railway.');
    return { attempted: false, submitted: false, reason: 'stagehand_llm_key_missing' };
  }

  let stagehand: StagehandClient | null = null;
  let ownedPage: StagehandOwnedPage | null = null;
  let agentCv: { path: string; filename: string } | null = null;
  // Function-scoped submit evidence: if anything throws AFTER a submit may have been
  // clicked, the catch must still return clickedSubmit=true, or the caller's
  // duplicate-apply guard is blind and launches another engine on a sent form.
  let sawSubmitEvidence = false;
  const provider = args.provider || providerForUrl(args.item.applyUrl);
  const beforeUrl = normalizeApplyUrl(args.item.applyUrl);
  const profileDir = localStagehandProfileDir(args.item);

  try {
    ensureStagehandChromePath();
    const { Stagehand } = await import('@browserbasehq/stagehand');
    // A worker crash used to orphan Chrome and its SingletonLock. Clean that
    // exact per-user profile before launch so the next application self-heals.
    await stopStagehandProfileBrowser(profileDir);
    await sleep(500);
    fs.mkdirSync(profileDir, { recursive: true });
    const logger = (line: { message?: string; category?: string }) => {
      if (line?.message && /error|warn|captcha|action|agent/i.test(line.message)) {
        console.log(`[job ${args.item.jobKey}] local-stagehand: ${line.message}`);
      }
    };
    const stagehandConfig = {
      env: 'LOCAL',
      model: stagehandDeepseekModel(args.item),
      localBrowserLaunchOptions: {
        userDataDir: profileDir,
        preserveUserDataDir: true,
        headless: HEADLESS,
        locale: 'sv-SE',
        viewport: { width: 1280, height: 900 },
        acceptDownloads: true,
        downloadsPath: path.join(os.tmpdir(), 'nexus-stagehand-downloads'),
        ignoreDefaultArgs: ['--enable-automation'],
        // 15s default is too tight on this 8GB machine: chrome-err.log showed the
        // DevTools port opening AFTER the worker had already given up (ECONNREFUSED),
        // and the cleanup then killed Chrome mid-start ("parent died").
        connectTimeoutMs: 60_000,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          // Slim startup: no GCM registration, component updates or sync churn
          // (these showed up as errors in chrome-err.log and slow the CDP port).
          '--disable-background-networking',
          '--disable-component-update',
          '--disable-sync',
          '--disable-default-apps',
          '--no-first-run',
          '--mute-audio',
        ],
      },
      selfHeal: true,
      disableAPI: true,
      // Required for agent excludeTools (we drop the screenshot tool — DeepSeek
      // is text-only). Stagehand gates that option behind the experimental flag.
      experimental: true,
      disablePino: true,
      logger,
    };
    // One retry on connection-shaped init failures: a cold Chrome start under
    // memory pressure can outlast even the raised timeout; the second attempt
    // starts against warmed caches and almost always connects.
    for (let attempt = 1; ; attempt++) {
      stagehand = new Stagehand(stagehandConfig as unknown as ConstructorParameters<typeof Stagehand>[0]) as unknown as StagehandClient;
      try {
        await stagehand.init();
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const connectFailure = /ECONNREFUSED|Timed out waiting for CDP|websocket probe timeout|\/json\/version/i.test(message);
        await stagehand?.close({ force: true }).catch(() => {});
        if (!connectFailure || attempt >= 2) throw error;
        await report(args.item.jobKey, 'Stagehand-browsern startade långsamt — försöker igen', message.slice(0, 160));
        await stopStagehandProfileBrowser(profileDir);
        await sleep(3000);
      }
    }
    const context = (stagehand as unknown as { context?: { pages?: () => StagehandOwnedPage[]; activePage?: () => StagehandOwnedPage | undefined; newPage?: (url?: string) => Promise<StagehandOwnedPage>; addInitScript?: (fn: () => void) => Promise<void> } }).context;
    await context?.addInitScript?.(() => {
      try { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); } catch { /* noop */ }
    }).catch(() => {});
    ownedPage = context?.activePage?.() ?? context?.pages?.()[0] ?? null;
    if (!ownedPage && context?.newPage) ownedPage = await context.newPage();
    if (!ownedPage) throw new Error('Stagehand local browser did not expose a page');

    await report(args.item.jobKey, 'Lokal Stagehand-superagent startar', `${provider} · ${args.reason}`);
    await ownedPage.goto(beforeUrl, { waitUntil: 'domcontentloaded', timeoutMs: 45_000 });
    await ownedPage.waitForLoadState('domcontentloaded', 15_000).catch(() => {});
    await ownedPage.waitForTimeout(1200);
    if (await dismissCookieBanner(ownedPage)) {
      await report(args.item.jobKey, 'Cookie-banner hanterad', 'Stagehand fortsätter på formuläret utan att använda ett agentsteg.');
      await ownedPage.waitForTimeout(700);
    }
    agentCv = await prepareCvForBrowserAgent(args.item.jobKey).catch(() => null);
    if (agentCv) {
      await report(args.item.jobKey, 'CV tillgängligt för Stagehand', agentCv.filename);
    }

    const systemPrompt = [
      'You are Nexus Apply Superagent, running in a local persistent browser profile without Browserbase.',
      'Your goal is to complete Swedish job applications end-to-end from the current page.',
      'Be autonomous and persistent: if one selector/button/path fails, try another visible path.',
      'Fill forms with the candidate facts given in the instruction and the reusable profile facts.',
      'CRITICAL DATA RULE: A field\'s placeholder / greyed-out example text (e.g. "201-555-0123", "namn@exempel.se", "https://www.linkedin.com/in/XXX") is NOT data — it is a hint. NEVER type placeholder or example text into a field. Only ever type a real candidate fact you were given. If you do not have a real value for a required field, LEAVE IT EMPTY and report it as missing rather than inventing or copying the example.',
      'Create or log in to candidate accounts when email/password fields are visible and credentials are provided.',
      'SCREENING STRATEGY (three tiers): (1) HARD FACTS — work authorization, citizenship, licenses, criminal record, previous employment at the company: answer ONLY from the provided candidate facts, never guess. (2) SKILLS/EXPERIENCE — answer confidently within the candidate\'s actual domain from the CV; do not undersell adjacent tools in the same field, but never claim certifications or licenses not listed. (3) OPEN-ENDED (why this role / tell us about yourself): write 2-3 specific sentences referencing THIS job and the candidate\'s real background — no generic filler. Demographics/EEO questions: always choose "Vill ej uppge"/"Decline to answer". Salary with a posted range: answer the midpoint; otherwise "Enligt överenskommelse".',
      'Use conservative truthful defaults for generic preferences, consent, availability, and dropdowns when the answer is non-factual.',
      'Do not invent unavailable legal/personal facts such as national ID/personnummer, degrees, licenses, references, employment history, BankID, 2FA, or verification codes.',
      'If the final submit/send application button is available and the application is complete, click it.',
      'Finish only after a thank-you/confirmation/received/submitted page is visible, or report the exact blocker.',
    ].join(' ');
    const instruction = [
      `Complete this job application for "${args.item.title}" at "${args.item.company}".`,
      'Navigate from the listing to the real form if needed.',
      'Fill every visible required field with the candidate facts below. Fill optional contact/profile fields too when you have a matching real fact.',
      'Do NOT type a field\'s example/placeholder text — if you lack a real value, leave the field empty.',
      agentCv
        ? `CV_UPLOAD: if the form asks for a resume/CV/file upload, upload this local file path exactly: ${agentCv.path} (${agentCv.filename}).`
        : 'CV_UPLOAD: no CV file path is available. If CV upload is strictly required and no file is already attached, report "CV required".',
      'For yes/no eligibility questions, answer yes only for age 18+, work authorization, privacy/terms consent, and basic availability when supported by the facts.',
      'ACCOUNT RULE: if the portal requires a candidate account, CREATE one — find and click "Skapa konto"/"Registrera"/"Sign up"/"Create account" when only a login form is visible, register with the candidate email and the %password% variable (repeat it in confirm-password fields), then continue the application. If the account already exists, log in with the same credentials instead. If an email verification code, SMS code, BankID, or CAPTCHA appears, stop and describe exactly what is needed.',
      'Try buttons labeled Ansök, Skicka, Skicka ansökan, Submit, Send, Continue, Next, Fortsätt, Apply, Start application.',
      'After submit, wait for confirmation text or URL before finishing.',
      stagehandFactsBlock(args.item),
    ].join(' ');

    const agent = stagehand.agent({
      mode: STAGEHAND_MODE,
      systemPrompt,
    });
    // Keep the DB lease alive while the agent works (reportTask re-arms it) so a
    // long run can never be swept + double-claimed mid-flight.
    const heartbeat = setInterval(() => {
      void reportTask(args.item, 'BROWSER_RUNNING', 'LOCAL_STAGEHAND_OWNED_RUNNING', { provider }).catch(() => {});
    }, 4 * 60 * 1000);
    let result: { success?: boolean; completed?: boolean; message?: string; actions?: Array<Record<string, unknown>> };
    try {
      result = await Promise.race([
        agent.execute({
          page: ownedPage,
          instruction,
          variables: stagehandVariables(args.item),
          maxSteps: STAGEHAND_OWNED_MAX_STEPS,
          toolTimeout: STAGEHAND_OWNED_TOOL_TIMEOUT_MS,
          // DeepSeek has no vision — the screenshot tool only produces images the
          // model can't read and 90s timeouts on hung pages. DOM tools (ariaTree,
          // act, fillForm) carry the whole flow.
          excludeTools: ['screenshot'],
          useSearch: false,
          highlightCursor: false,
        }),
        (async () => {
          await sleep(STAGEHAND_OWNED_DEADLINE_MS);
          throw new Error(`local Stagehand exceeded ${Math.round(STAGEHAND_OWNED_DEADLINE_MS / 1000)}s deadline — handing over to fallback chain`);
        })(),
      ]);
      } finally {
        clearInterval(heartbeat);
      }
      // Stagehand reports provider quota failures as a normal agent result in
      // some adapters. Do not spend another continuation attempt, inspect form
      // validation, or start Skyvern with the same exhausted provider. Move to
      // the next configured LLM immediately.
      if (isLlmCapacityError(String(result.message ?? ''))) {
        const capacityReason = String(result.message ?? 'LLM capacity exhausted');
        await report(
          args.item.jobKey,
          'Stagehand kvotfel — provar fallback-LLM',
          `${args.item.stagehandLlm?.provider || 'unknown'}: ${capacityReason.slice(0, 160)}`,
        );
        return {
          attempted: true,
          submitted: false,
          clickedSubmit: false,
          reason: capacityReason,
          capacityError: true,
        };
      }
      await ownedPage.waitForLoadState('networkidle', 20_000).catch(() => {});
    await ownedPage.waitForTimeout(2000);
    const actionText = JSON.stringify(result.actions ?? []).slice(0, 5000);
    // Only count a REAL final-submit phrase. A bare "Ansök"/"Apply" click usually just
    // OPENS the form — counting it as a submit would falsely stop the engine chain
    // (duplicate-apply guard) on jobs where nothing was ever sent.
    let clickedSubmit = /(skicka (in )?(min |din )?ansökan|submit (my |your |the )?application|send (my |the )?application|slutför ansökan|complete application|skicka ansökan)/i.test(actionText);
    sawSubmitEvidence = clickedSubmit;
    // Audit snapshot from the agent's page too — the DOM is engine-agnostic truth.
    const agentAnswers = await snapshotFormAnswers(ownedPage as { evaluate: <R>(fn: () => R) => Promise<R> });
    if (agentAnswers.length) answerSnapshots.set(args.item.jobKey, agentAnswers);
    let verified = (await verifySubmittedStagehand(ownedPage, beforeUrl)) || (await softSubmitSuccessStagehand(ownedPage));
    if (!verified) {
      const repaired = await repairAndSubmitStagehandPage(ownedPage, args.item);
      if (repaired.changed || repaired.clickedSubmit) {
        clickedSubmit = clickedSubmit || repaired.clickedSubmit;
        sawSubmitEvidence = clickedSubmit;
        await report(
          args.item.jobKey,
          'Lokal Stagehand efterreparation',
          `${repaired.changed} fält/val korrigerade${repaired.clickedSubmit ? ' · submit klickad' : ''}`,
        );
        await ownedPage.waitForLoadState('networkidle', 20_000).catch(() => {});
        await ownedPage.waitForTimeout(2500);
        verified = (await verifySubmittedStagehand(ownedPage, beforeUrl)) || (await softSubmitSuccessStagehand(ownedPage));
      }
    }
    if (!verified && await stagehandPageStillNeedsWork(ownedPage)) {
      await report(args.item.jobKey, 'Stagehand fortsätter efter tidigt stopp', 'Sidan har fortfarande formulär eller ansökningsknappar.');
      const continuation = await Promise.race([
        agent.execute({
          page: ownedPage,
          instruction: [
            'You stopped before the application was confirmed. Continue from the current page in the SAME browser.',
            'Do not call done while a profile/signup/login/application form or submit/continue button is still visible.',
            'Fix visible validation errors, finish account/profile creation if required, upload the CV file if needed, then continue to the real job application submit.',
            'Stop only when a thank-you/received/submitted confirmation is visible, or when a hard blocker appears: email/SMS verification code, BankID, CAPTCHA, or a missing truthful fact.',
            agentCv ? `CV file path: ${agentCv.path}` : 'No CV file path is available.',
            stagehandFactsBlock(args.item),
          ].join(' '),
          variables: stagehandVariables(args.item),
          maxSteps: Math.min(14, STAGEHAND_OWNED_MAX_STEPS),
          toolTimeout: STAGEHAND_OWNED_TOOL_TIMEOUT_MS,
          excludeTools: ['screenshot'],
          useSearch: false,
          highlightCursor: false,
        }),
        (async () => {
          await sleep(Math.min(180_000, Math.max(60_000, Math.floor(STAGEHAND_OWNED_DEADLINE_MS / 2))));
          throw new Error('local Stagehand continuation deadline reached');
        })(),
      ]);
      result = {
        ...continuation,
        actions: [...(result.actions ?? []), ...(continuation.actions ?? [])],
        message: continuation.message ?? result.message,
      };
      const continuationText = JSON.stringify(continuation.actions ?? []).slice(0, 4000);
      clickedSubmit = clickedSubmit || /(skicka (in )?(min |din )?ansökan|submit (my |your |the )?application|send (my |the )?application|slutför ansökan|complete application|skicka ansökan)/i.test(continuationText);
      sawSubmitEvidence = sawSubmitEvidence || clickedSubmit;
      await ownedPage.waitForLoadState('networkidle', 20_000).catch(() => {});
      await ownedPage.waitForTimeout(2500);
      verified = (await verifySubmittedStagehand(ownedPage, beforeUrl)) || (await softSubmitSuccessStagehand(ownedPage));
    }
    if (verified) {
      // Portal confirmation seen — from here on this counts as a clicked submit even
      // if recording throws, so no fallback engine may re-apply.
      sawSubmitEvidence = true;
      await markSubmittedByWorker(
        args.item,
        provider,
        args.stageReport,
        'SUBMITTED_VERIFIED_LOCAL_STAGEHAND_OWNED',
        ownedPage.url(),
        'Skickade ansökan (bekräftad via lokal Stagehand)',
      );
      return { attempted: true, submitted: true, clickedSubmit };
    }
    const validationErrors = await visibleValidationErrorsStagehand(ownedPage);
    const reason = validationErrors.length
      ? `Stagehand stoppades av validering: ${validationErrors.join(' · ').slice(0, 240)}`
      : String(result.message || 'Stagehand kunde inte verifiera inskickad ansökan').slice(0, 300);
    // Quota errors surface here as a failed result, not an exception — without
    // this the cooldown never trips and every queued job re-burns the dead quota.
    if (isLlmCapacityError(String(result.message ?? ''))) {
      stagehandGlobalCooldownUntil = Date.now() + llmCapacityCooldownMs(String(result.message ?? ''));
      await report(args.item.jobKey, 'Stagehand pausad efter modellkvot', `Agentmotorn pausar till ${new Date(stagehandGlobalCooldownUntil).toISOString()}.`);
    }
    await report(args.item.jobKey, 'Lokal Stagehand kunde inte verifiera submit', reason);
    await deadLetter(args.item.jobKey, 'local_stagehand_owned_unverified', reason, await captureStagehand(ownedPage, {
      applyUrl: args.item.applyUrl,
      provider,
      stageReport: args.stageReport,
      clickedSubmit,
      stagehandMessage: result.message,
      actions: result.actions?.slice(0, 12),
      validationErrors,
    }));
    return { attempted: true, submitted: false, clickedSubmit, reason };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isLlmCapacityError(message)) {
      stagehandGlobalCooldownUntil = Date.now() + llmCapacityCooldownMs(message);
      await report(args.item.jobKey, 'Stagehand pausad efter modellkvot', `Agentmotorn pausar till ${new Date(stagehandGlobalCooldownUntil).toISOString()}.`);
    }
    await report(args.item.jobKey, 'Lokal Stagehand-superagent misslyckades', message);
    // Preserve submit evidence through the error path — see sawSubmitEvidence above.
    return { attempted: true, submitted: false, clickedSubmit: sawSubmitEvidence, reason: message };
  } finally {
    await stagehand?.close({ force: true }).catch(() => {});
    await sleep(500);
    await stopStagehandProfileBrowser(profileDir);
    if (agentCv?.path) fs.unlink(agentCv.path, () => {});
  }
}

export async function submitAuthForm(page: Page, item: QueueItem, mode: 'login' | 'create'): Promise<{ ok: boolean; detail: string }> {
  const account = item.applyAccount;
  const email = account?.email?.trim() ?? '';
  const password = account?.password?.trim() ?? '';
  if (!email || !password) return { ok: false, detail: 'apply_account_credentials_missing' };

  const beforeUrl = page.url();
  const { fullName, firstName, lastName } = splitName(account?.name, email);
  const phone = account?.phone?.trim() || item.applyProfile?.phone?.trim() || '';
  let lastDetail = 'auth_did_not_progress';
  let sawAnyField = false;

  for (let pass = 1; pass <= 4; pass++) {
    const snapshot = await visibleAuthFieldSnapshot(page);
    sawAnyField = sawAnyField || snapshot.total > 0;

    let emailFilled = await fillVisibleEverywhere(page, [
      'input[type=email]',
      'input[autocomplete=email]',
      'input[name*="email" i]',
      'input[id*="email" i]',
      'input[placeholder*="email" i]',
      'input[placeholder*="e-post" i]',
      'input[name*="mail" i]',
      'input[id*="mail" i]',
    ], email);
    let passwordFilled = await fillVisibleEverywhere(page, ['input[type=password]'], password, { all: mode === 'create' });
    const semanticFilled = await fillAuthBySemanticLabel(page, { email, password, phone, fullName, firstName, lastName });
    const remainingFilled = await fillRemainingAuthFields(page, { email, fullName, phone });
    if (semanticFilled) {
      emailFilled = Math.max(emailFilled, 1);
      passwordFilled = Math.max(passwordFilled, snapshot.password > 0 ? 1 : passwordFilled);
    }
    if (remainingFilled) emailFilled = Math.max(emailFilled, 1);

    if (mode === 'create') {
      await fillVisibleEverywhere(page, ['input[autocomplete=name]', 'input[name*="full" i][name*="name" i]', 'input[id*="full" i][id*="name" i]', 'input[placeholder*="name" i]', 'input[placeholder*="namn" i]'], fullName);
      await fillVisibleEverywhere(page, ['input[autocomplete=given-name]', 'input[name*="first" i]', 'input[id*="first" i]', 'input[placeholder*="förnamn" i]'], firstName);
      await fillVisibleEverywhere(page, ['input[autocomplete=family-name]', 'input[name*="last" i]', 'input[id*="last" i]', 'input[placeholder*="efternamn" i]'], lastName);
      if (phone) await fillVisibleEverywhere(page, ['input[type=tel]', 'input[autocomplete=tel]', 'input[name*="phone" i]', 'input[id*="phone" i]', 'input[placeholder*="telefon" i]', 'input[placeholder*="mobil" i]'], phone);
      await fillRemainingAuthFields(page, { email, fullName, phone });
      await forceFillRequiredAuthDom(page, { email, fullName, phone });
      await fillRequiredAuthByLocator(page, { email, fullName, phone });
      for (const root of pageRoots(page)) await checkRequiredAccountBoxes(root);
    }

    const filledSomething = emailFilled + passwordFilled + semanticFilled + remainingFilled > 0;
    if (!filledSomething && snapshot.total === 0) {
      const opened = mode === 'create'
        ? await clickAction(page, CREATE_ACCOUNT_LINKS)
        : await clickAction(page, LOGIN_ACTIONS);
      if (opened) {
        await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
        await page.waitForTimeout(1200);
        continue;
      }
      return { ok: false, detail: 'auth_fields_not_found' };
    }

    const clicked = await clickAction(page, mode === 'create' ? CREATE_ACCOUNT_ACTIONS : LOGIN_ACTIONS);
    if (!clicked) {
      const submit = page.locator('form button[type=submit], form input[type=submit], button[type=submit], input[type=submit]').first();
      if ((await submit.count().catch(() => 0)) > 0) {
        await submit.click({ timeout: 8000 }).catch(async () => {
          await submit.evaluate((el) => (el as HTMLElement).click()).catch(() => {});
        });
      } else if (pass < 4) {
        lastDetail = 'auth_submit_not_found';
        continue;
      } else {
        return { ok: false, detail: 'auth_submit_not_found' };
      }
    }
    await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(1500);

    const text = `${page.url()} ${await bodyText(page)}`;
    if (/captcha|robot|verify you are human/i.test(text)) return { ok: false, detail: 'captcha_or_robot_check' };
    if (/verify|verification|confirm.*email|bekräfta.*e-?post|kod|code|two.?factor|2fa|bankid|magic link/i.test(text)) {
      const continued = await continueWithInboxVerification(page, item, beforeUrl, providerForUrl(item.applyUrl));
      if (continued) return { ok: true, detail: 'inbox_verification_completed_native_submit' };
      return { ok: false, detail: 'email_or_2fa_verification_required' };
    }
    const authError = /invalid|incorrect|wrong password|fel lösenord|kunde inte logga in|no account|not found/i.test(text);
    if (mode === 'create' && /already exists|redan registrerad|finns redan|account exists|email.*taken|e-?post.*används/i.test(text)) {
      return { ok: false, detail: 'account_already_exists' };
    }
    const after = await visibleAuthFieldSnapshot(page);
    const stillPassword = after.password > 0 || (await visiblePasswordCount(page)) > 0;
    if (!stillPassword && (page.url() !== beforeUrl || !authError)) return { ok: true, detail: `${mode}_submitted_pass_${pass}` };
    if (authError) return { ok: false, detail: 'auth_rejected' };
    if (pass < 4 && (after.total > 0 || page.url() !== beforeUrl)) {
      lastDetail = 'auth_multistep_continues';
      continue;
    }
  }

  const requested = await page.evaluate(() => {
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const form = Array.from(document.querySelectorAll('form')).find((candidate) =>
      visible(candidate) && candidate.querySelector('input[type="password"], input[type="email"], input[name*="mail" i]'),
    ) as HTMLFormElement | undefined;
    if (!form) return false;
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.submit();
    return true;
  }).catch(() => false);
  if (requested) {
    await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(1000);
    if ((await visiblePasswordCount(page)) === 0 && page.url() !== beforeUrl) return { ok: true, detail: `${mode}_submitted_native` };
  }
  return { ok: false, detail: sawAnyField ? lastDetail : 'auth_fields_not_found' };
}

export async function attemptAccountAutomation(page: Page, item: QueueItem): Promise<{ status: 'continued' | 'needs_human' | 'failed'; reason: string }> {
  const account = item.applyAccount;
  if (!account?.email || !account.password) return { status: 'needs_human', reason: 'apply_account_credentials_missing' };

  const text = `${page.url()} ${await bodyText(page)}`.toLowerCase();
  if (/captcha|robot|verify you are human/.test(text)) {
    return { status: 'needs_human', reason: 'captcha_or_robot_check' };
  }
  if (isHardVerificationBlockerText(text)) {
    // 1. FIRST: a code/magic-link the user pasted inline (waitpoint answer) travels
    // with this retry as a transient answer — consume it before anything else.
    const transientEntries = Object.entries(item.transientAnswers ?? {});
    const pasted = transientEntries.find(([k, v]) => /kod|code|verif|2fa|mfa|magic/.test(k) && v.trim())?.[1]
      ?? transientEntries.map(([, v]) => v.trim()).find((v) => /^\d{4,8}$/.test(v) || /^https?:\/\//i.test(v));
    if (pasted) {
      const value = pasted.trim();
      if (/^https?:\/\//i.test(value)) {
        await report(item.jobKey, 'Öppnar magic-link du klistrade in');
        await page.goto(value, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
        if (!isHardVerificationBlockerText(await bodyText(page))) {
          return { status: 'continued', reason: 'user_pasted_magic_link' };
        }
      } else {
        const filled = await fillInboxCode(page, value);
        if (filled) {
          await clickAction(page, ['Verifiera', 'Bekräfta', 'Fortsätt', 'Skicka', 'Logga in', 'Verify', 'Confirm', 'Continue', 'Submit']);
          await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
          await page.waitForTimeout(1500);
          if (!isHardVerificationBlockerText(await bodyText(page))) {
            await report(item.jobKey, 'Verifieringskod du klistrade in fungerade — fortsätter');
            return { status: 'continued', reason: 'user_pasted_code_accepted' };
          }
        }
      }
    }
    // 2. Then the automated inbox route (requires Gmail read consent — optional).
    const continued = await continueWithInboxVerification(page, item, page.url(), providerForUrl(item.applyUrl));
    if (continued) return { status: 'continued', reason: 'inbox_verification_completed' };
    return { status: 'needs_human', reason: 'email_or_2fa_verification_required' };
  }

  const looksCreate = /create account|sign up|register|skapa konto|registrera|new account|candidate account/.test(text) || await looksLikeCreateAccountForm(page);
  if (looksCreate && account.autoCreate) {
    const created = await submitAuthForm(page, item, 'create');
    if (created.ok) return { status: 'continued', reason: created.detail };
    if (created.detail === 'account_already_exists') {
      const loggedIn = await submitAuthForm(page, item, 'login');
      if (loggedIn.ok) return { status: 'continued', reason: 'existing_account_login_submitted' };
      return { status: 'needs_human', reason: loggedIn.detail };
    }
    return { status: 'needs_human', reason: created.detail };
  }

  // CREATE-FIRST on portals where we have never had a working session: submitting
  // a login with credentials that don't exist there just paints an error banner
  // (the exact failure the user reported). Only login-first when this provider is
  // already known logged_in from an earlier run.
  const authProvider = providerForUrl(item.applyUrl);
  const knownGoodLogin = (item.browserHealth ?? []).some((h) => h.provider === authProvider && h.status === 'logged_in');
  if (account.autoCreate && !knownGoodLogin) {
    const openedCreateFirst = await clickAction(page, CREATE_ACCOUNT_LINKS);
    if (openedCreateFirst) {
      await report(item.jobKey, 'Skapar konto först', `${authProvider} · ingen tidigare inloggning känd på portalen`);
      await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1200);
      const createdFirst = await submitAuthForm(page, item, 'create');
      if (createdFirst.ok) return { status: 'continued', reason: createdFirst.detail };
      if (createdFirst.detail === 'account_already_exists') {
        const relogged = await submitAuthForm(page, item, 'login');
        if (relogged.ok) return { status: 'continued', reason: 'existing_account_login_submitted' };
        return { status: 'needs_human', reason: relogged.detail };
      }
      if (createdFirst.detail === 'email_or_2fa_verification_required') return { status: 'needs_human', reason: createdFirst.detail };
      // Other create failure → fall through and try plain login below.
    }
  }

  const loggedIn = await submitAuthForm(page, item, 'login');
  if (loggedIn.ok) return { status: 'continued', reason: loggedIn.detail };
  if (loggedIn.detail === 'email_or_2fa_verification_required') return { status: 'needs_human', reason: loggedIn.detail };

  if (account.autoCreate) {
    const openedCreate = await clickAction(page, CREATE_ACCOUNT_LINKS);
    if (openedCreate) {
      await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1200);
      const created = await submitAuthForm(page, item, 'create');
      if (created.ok) return { status: 'continued', reason: created.detail };
      if (created.detail === 'account_already_exists') {
        const relogged = await submitAuthForm(page, item, 'login');
        if (relogged.ok) return { status: 'continued', reason: 'existing_account_login_submitted' };
        return { status: 'needs_human', reason: relogged.detail };
      }
      return { status: 'needs_human', reason: created.detail };
    }
  }

  return { status: 'needs_human', reason: loggedIn.detail };
}

export async function clickSubmit(page: Page): Promise<{ clicked: boolean; strategy: string }> {
  // Prefer an actual form submit control. Many SPAs use the same visible label
  // for the CTA that merely opens a drawer and for the final submit button.
  for (const root of pageRoots(page)) {
    const submit = root.locator('form button[type=submit], form input[type=submit], button[type=submit], input[type=submit]').first();
    if ((await submit.count().catch(() => 0)) > 0) {
      await submit.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
      const clicked = await submit.click({ timeout: 8000 }).then(() => true).catch(async () => {
        return submit.evaluate((el) => {
          (el as HTMLElement).click();
          return true;
        }).catch(() => false);
      });
      if (clicked) return { clicked: true, strategy: 'type_submit' };
    }
  }

  if (await clickAction(page, SUBMIT_ACTIONS)) return { clicked: true, strategy: 'label' };

  for (const root of pageRoots(page)) {
    const requested = await root.evaluate(() => {
    const forms = Array.from(document.querySelectorAll('form')).filter((form) => {
      const rect = form.getBoundingClientRect();
      const fields = form.querySelectorAll('input:not([type=hidden]), textarea, select, [contenteditable="true"]').length;
      return rect.width > 0 && rect.height > 0 && fields > 0;
    });
    const form = forms.at(-1) as HTMLFormElement | undefined;
    if (!form) return false;
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.submit();
    return true;
    }).catch(() => false);
    if (requested) return { clicked: true, strategy: 'request_submit' };
  }

  return { clicked: false, strategy: 'none' };
}

async function parkWaitpoint(args: {
  item: QueueItem;
  kind?: 'ANSWER_QUESTION' | 'SOLVE_CAPTCHA' | 'CONFIRM_SUBMIT';
  summary: string;
  filled: FilledField[];
  missing?: MissingField[];
  provider?: string;
  stageReport?: StageReport[];
  liveViewUrl?: string;
  browserSessionId?: string;
}): Promise<string | null> {
  const res = await api<{ waitpointId: string }>('/api/worker/prepared', {
    method: 'POST',
    body: JSON.stringify({
      jobKey: args.item.jobKey,
      applyUrl: args.item.applyUrl,
      kind: args.kind,
      summary: args.summary,
      filled: args.filled,
      missing: args.missing ?? [],
      provider: args.provider ?? null,
      stageReport: args.stageReport ?? [],
      liveViewUrl: args.liveViewUrl ?? null,
      browserSessionId: args.browserSessionId ?? null,
    }),
  });
  return res.waitpointId ?? null;
}

async function waitForWaitpointResolution(jobKey: string, waitpointId: string): Promise<'RESOLVED' | 'OPEN' | 'EXPIRED' | 'UNKNOWN'> {
  const deadline = Date.now() + HUMAN_HANDOFF_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(HUMAN_HANDOFF_POLL_MS);
    try {
      const { status } = await api<{ status: 'OPEN' | 'RESOLVED' | 'EXPIRED' | 'UNKNOWN' }>(
        `/api/worker/waitpoint-status?id=${encodeURIComponent(waitpointId)}`,
      );
      if (status === 'RESOLVED' || status === 'EXPIRED') return status;
      await report(jobKey, 'Väntar på mänskligt steg', `${Math.ceil((deadline - Date.now()) / 1000)}s kvar`);
    } catch (e) {
      console.error(`[job ${jobKey}] waitpoint poll failed:`, e instanceof Error ? e.message : e);
    }
  }
  return 'OPEN';
}

function requiresHumanTruth(missing: MissingField[]): boolean {
  return missing.some((field) => {
    const text = `${field.label} ${field.name ?? ''} ${field.reason}`.toLowerCase();
    // CAPTCHA is deliberately NOT here: it should retry/diagnose through the
    // browser chain instead of being treated as missing truthful user data.
    // Identity/authorization walls (BankID, 2FA, personnummer, references) require a human.
    return /bankid|2fa|two.?factor|mfa|verification|verifiering|kod|code|personnummer|social security|ssn|national id|passnummer|passport|referens|reference|videofråga|video question|videosvar|camera|kamera/.test(text);
  });
}

function isHardVerificationBlockerText(value: string | null | undefined): boolean {
  const text = String(value ?? '').toLowerCase();
  // CAPTCHA is intentionally NOT here: CAPTCHA-like pages retry/diagnose through
  // the browser chain. This hard stop is for account/email verification flows
  // that require inbox/SMS/BankID continuation.
  // NOTE: "glömt lösenord"/"forgot password"/"password reset" are DELIBERATELY not
  // matched — they are a link present on virtually every login page, so matching
  // them flagged ordinary logins as a 2FA wall and parked jobs forever ("waiting
  // for verification for no reason"). Only match ACTIVE verification signals.
  return /bankid|two.?factor|\b2fa\b|\bmfa\b|verification code|verifieringskod|email code|sms code|e-?postkod|sms-kod|bekräftelsekod|engångskod|one[-\s]?time code|\botp\b|magic link|skicka kod|send code|enter (the )?code|ange (koden|verifieringskod)/.test(text);
}

async function stopForHardVerificationBlocker(args: {
  item: QueueItem;
  page: Page;
  provider: string;
  stageReport: StageReport[];
  reason: string;
  phase?: string;
}): Promise<void> {
  const phase = args.phase ?? 'EMAIL_OR_HUMAN_VERIFICATION_REQUIRED';
  await report(args.item.jobKey, 'Stoppad av verifieringssteg', args.reason);
  await parkWaitpoint({
    item: args.item,
    kind: 'ANSWER_QUESTION',
    summary: `Ansökningsflödet kräver verifieringskod, reset-länk, BankID eller 2FA. Workern stoppar här för att inte skapa loopar eller dubbla kontoförsök. Det här blir automatiserbart när inbox-/kodläsning är kopplad och tillåten.`,
    filled: [],
    missing: [{ label: 'Verifieringssteg', reason: args.reason, required: true }],
    provider: args.provider,
    stageReport: args.stageReport,
  }).catch(() => null);
  await deadLetter(args.item.jobKey, phase.toLowerCase(), args.reason, await capture(args.page, {
    applyUrl: args.item.applyUrl,
    provider: args.provider,
    stageReport: args.stageReport,
  }));
  await reportTask(args.item, 'BLOCKED_HUMAN', phase, {
    provider: args.provider,
    stageReport: args.stageReport,
    lastError: args.reason,
  });
}

/**
 * The worker hit REQUIRED fields it couldn't answer from the user's Application
 * Info. Report them so they surface in the Profile tab for the user to fill once —
 * that's what makes the profile grow from real encounters. We only forward reusable
 * personal-info fields (short labels), never per-job free-text like motivation /
 * cover-letter prompts, and never truth-gated fields (personnummer, BankID, …).
 */
// A raw field id/name leaking as a "question" (radio_40806, field_12, cb-3) is
// worse than no chip at all — it reads as noise the user can't act on.
function looksLikeRawFieldId(label: string): boolean {
  return label.split(/\s+/).some((word) => /^[a-z]{0,6}[_-]\d{2,}$/i.test(word) || /^(radio|checkbox|field|input|cb|opt)[_-]?\d+$/i.test(word));
}

// Strip raw ids and option-only text so we don't store "Ja Ja radio_40806" as a
// question. If the label is just an option value, it's not a user-facing question.
function cleanFieldLabel(label: string): string | null {
  let out = label
    .replace(/\*/g, '')
    .replace(/\b(obligatorisk[t]?|krävs|required|valfri[tt]?|optional)\b/gi, '')
    // Remove raw field ids like radio_40806, field_12, cb-3 anywhere in the text.
    .replace(/\b[a-z]{0,6}[_-]\d{2,}\b/gi, '')
    .replace(/\b(?:radio|checkbox|field|input|cb|opt)[_-]?\d+\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Container text often carries the question twice (visible label + aria text)
  // plus trailing autocomplete helper text — seen live as
  // "Vad gör du i dagsläget? Vad gör du i dagsläget? Menade du". Keep one copy
  // and drop the helper fragment.
  const doubled = out.match(/^(.{6,}?[?.!]?)\s+\1(?=\s|$)/i);
  if (doubled) out = (doubled[1] + out.slice(doubled[0].length)).replace(/\s+/g, ' ').trim();
  out = out.replace(/\s*\b(menade du|did you mean)\b.*$/i, '').trim();
  // If after stripping we only have option text (Ja/Nej/Ingen/etc), drop it.
  const optionOnly = /^(ja|nej|ingen|ja,\s*inom\s*\w+|vill inte uppge|vet ej|other|annat)$/i;
  if (optionOnly.test(out)) return null;
  // Drop generic placeholders the browser puts in empty inputs.
  const generic = /^(ditt svar|ditt svar\.\.\.|skriv här|ange|välj|select|svar)$/i;
  if (generic.test(out)) return null;
  return out || null;
}

async function requestProfileFields(jobKey: string, missing: MissingField[]): Promise<void> {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
  const seen = new Set<string>();
  const fields = missing
    .filter((m) => !requiresHumanTruth([m]))
    .map((m) => cleanFieldLabel(m.label || m.name || ''))
    .filter((label): label is string =>
      Boolean(label) &&
      (label as string).length >= 3 &&
      (label as string).length <= 60 &&
      !looksLikeRawFieldId(label as string) &&
      !/berätta|beskriv|varför|motivera|why|describe|tell us|cover ?letter|personligt ?brev|meddelande|message|fritext|free ?text/i.test(label as string))
    .map((label) => ({ key: slug(label), label }))
    .filter((f) => f.key && !seen.has(f.key) && seen.add(f.key));
  if (fields.length === 0) return;
  try {
    await api('/api/worker/field-request', { method: 'POST', body: JSON.stringify({ jobKey, fields }) });
  } catch {
    // Best-effort: never let profile-growth reporting derail the apply run.
  }
}

async function softEscalate(args: {
  item: QueueItem;
  phase: string;
  reason: string;
  page: Page;
  provider: string;
  stageReport: StageReport[];
  diagnostics?: Record<string, unknown>;
}) {
  if (isHardVerificationBlockerText(`${args.phase} ${args.reason}`)) {
    await stopForHardVerificationBlocker({
      item: args.item,
      page: args.page,
      provider: args.provider,
      stageReport: args.stageReport,
      reason: args.reason,
      phase: args.phase.includes('EMAIL') ? args.phase : 'EMAIL_OR_HUMAN_VERIFICATION_REQUIRED',
    });
    return;
  }
  // CAPTCHA phases stay IN the retry chain. Only identity walls (BankID,
  // missing truthful facts, email verification) bypass the engines.
  if (!/BANKID|MISSING_TRUTHFUL|EMAIL_|SUBMIT_CONFIRMATION_REQUIRED/i.test(args.phase)) {
    const stagehandOwned = await runLocalStagehandOwnedFullApply({
      item: args.item,
      provider: args.provider,
      stageReport: args.stageReport,
      reason: `${args.phase}: ${args.reason}`,
    });
    if (stagehandOwned.submitted) return;
    // Duplicate-apply guard: if Stagehand already CLICKED a submit without a
    // verified failure, the application may have landed — never launch another
    // full-apply engine on the same job. Mark unverified and stop.
    if (stagehandOwned.clickedSubmit) {
      await api('/api/worker/unverified-submission', {
        method: 'POST',
        body: JSON.stringify({
          jobKey: args.item.jobKey,
          externalRef: normalizeApplyUrl(args.item.applyUrl),
          reason: stagehandOwned.reason ?? 'local Stagehand clicked submit but no portal confirmation was detected',
        }),
      }).catch(() => {});
      await reportTask(args.item, 'SUBMIT_UNVERIFIED', 'LOCAL_STAGEHAND_SUBMIT_UNVERIFIED', {
        provider: args.provider,
        stageReport: args.stageReport,
        lastError: stagehandOwned.reason ?? 'local Stagehand clicked submit but no portal confirmation was detected',
      });
      await report(args.item.jobKey, 'Lokal Stagehand klickade submit men verifierade inte', 'Stoppar agentkedjan för att undvika dubbelansökan.');
      return;
    }
    if (stagehandOwned.attempted) {
      await report(
        args.item.jobKey,
        'Lokal Stagehand gav tillbaka kontrollen',
        stagehandOwned.reason ?? 'Fortsätter med normal retry/diagnostik.',
      );
    }
    if (isJobClosedText(stagehandOwned.reason)) {
      const detail = stagehandOwned.reason ?? 'Portalen säger att jobbet är stängt eller tillsatt.';
      await report(args.item.jobKey, 'Jobbet är stängt — autopilot går vidare', detail);
      await reportSkipped(args.item.jobKey, 'JOB_CLOSED', detail);
      await reportTask(args.item, 'SKIPPED', 'JOB_CLOSED', {
        provider: args.provider,
        stageReport: args.stageReport,
        lastError: 'job_closed_not_accepting_applications',
      });
      return;
    }
    if (isHardVerificationBlockerText(stagehandOwned.reason)) {
      await stopForHardVerificationBlocker({
        item: args.item,
        page: args.page,
        provider: args.provider,
        stageReport: args.stageReport,
        reason: stagehandOwned.reason ?? args.reason,
        phase: 'EMAIL_OR_HUMAN_VERIFICATION_REQUIRED',
      });
      return;
    }
    const skyvern = await runSkyvernFallback({
      item: args.item,
      provider: args.provider,
      stageReport: args.stageReport,
      reason: `${args.phase}: ${stagehandOwned.reason || args.reason}`,
    });
    if (skyvern.submitted) return;
    if (skyvern.clickedSubmit) return;
  }
  await deadLetter(args.item.jobKey, args.phase.toLowerCase(), args.reason, await capture(args.page, {
    applyUrl: args.item.applyUrl,
    stageReport: args.stageReport,
    ...(args.diagnostics ?? {}),
  }));
  const nextPhase = shouldEscalateWithBrowserbase(args.item, args.phase)
    ? `ESCALATE_BROWSERBASE_${args.phase}`
    : args.phase;
  await report(
    args.item.jobKey,
    nextPhase.startsWith('ESCALATE_BROWSERBASE') ? 'Autopilot eskalerar' : 'Autopilot går vidare',
    nextPhase.startsWith('ESCALATE_BROWSERBASE')
      ? `${args.phase}: nästa försök kör Browserbase/agent-läge automatiskt`
      : `${args.phase}: lokal retry/Stagehand-diagnostik sparad (${args.reason})`,
  );
  await reportTask(args.item, 'RETRY_SCHEDULED', nextPhase, {
    provider: args.provider,
    stageReport: args.stageReport,
    lastError: args.reason,
  });
}

async function applyDiscoveredEmail(item: QueueItem, emailOrMailto: string, provider: string, stageReport: StageReport[]) {
  const result = await api<{ status: 'sent' | 'not_sent' | 'skipped'; reason?: string }>('/api/worker/email-apply', {
    method: 'POST',
    body: JSON.stringify({ jobKey: item.jobKey, email: emailOrMailto, sourceUrl: item.applyUrl }),
  });
  if (result.status === 'sent') {
    await report(item.jobKey, 'Skickade e-postansökan automatiskt', emailOrMailto);
    await reportTask(item, 'SUBMITTED_VERIFIED', 'EMAIL_APPLIED_FROM_BROWSER_DISCOVERY', {
      provider,
      stageReport,
    });
    return true;
  }
  if (result.status === 'skipped') {
    await report(item.jobKey, 'E-postansökan hoppades över', result.reason ?? 'job_already_final');
    return true;
  }
  await report(item.jobKey, 'E-postväg hittad men kunde inte skickas automatiskt', result.reason ?? 'not_sent');
  await reportTask(item, 'RETRY_SCHEDULED', 'EMAIL_DISCOVERED_NOT_SENT', {
    provider,
    stageReport,
    lastError: result.reason ?? 'email_discovered_not_sent',
  });
  return true;
}

/** Scrape a plausible application/contact email from the visible page text. */
async function scrapePageEmail(page: Page): Promise<string | null> {
  try {
    const text = await page.locator('body').innerText({ timeout: 3000 });
    const found = [...text.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map((m) => m[0].toLowerCase());
    const clean = found.filter((e) => !/(no-?reply|noreply|donotreply|example\.|@sentry|@wixpress|\.(png|jpg|gif))/i.test(e));
    if (clean.length === 0) return null;
    return clean.find((e) => /(jobb|job|ansok|ansök|apply|rekry|recruit|\bhr\b|career|karriar|karriär|kontakt|info)/i.test(e)) ?? clean[0];
  } catch {
    return null;
  }
}

/**
 * Last-resort completion when a form can't be filled/submitted: apply by EMAIL.
 * Scrapes the page for a contact address and hands off to /api/worker/email-apply,
 * which ALSO checks the job ad's description — so a form dead-end still completes as
 * a real emailed application whenever any address exists. Returns true if it landed.
 */
async function tryEmailFallback(item: QueueItem, page: Page, provider: string, stageReport: StageReport[]): Promise<boolean> {
  const pageEmail = await scrapePageEmail(page);
  await report(item.jobKey, 'Formulär gick inte — provar e-postansökan', pageEmail ?? 'söker kontaktadress i annonsen');
  const result = await api<{ status: string; reason?: string }>('/api/worker/email-apply', {
    method: 'POST',
    body: JSON.stringify({ jobKey: item.jobKey, email: pageEmail ?? '', sourceUrl: item.applyUrl }),
  }).catch(() => ({ status: 'error' as const, reason: 'request_failed' }));
  if (result.status === 'sent') {
    await report(item.jobKey, 'Skickade e-postansökan (fallback)', pageEmail ?? 'kontakt ur annonsen');
    await reportTask(item, 'SUBMITTED_VERIFIED', 'EMAIL_APPLIED_FALLBACK', { provider, stageReport });
    return true;
  }
  if (result.status === 'skipped') return true;
  return false; // no address found → caller proceeds to its normal failure path
}

// ── Guardrail: don't re-grind jobs stuck behind a human/login/CAPTCHA wall ──
// A job that hits a wall we can't legitimately pass (portal login, CAPTCHA,
// robot-check) was being re-claimed and fully re-run every poll cycle — wasteful
// (browser launches + cloud-agent credits) with zero chance of progress until the
// user connects a session. Park it in-memory and skip it until the cooldown ends.
const HARD_WALL_COOLDOWN_MS = Number(process.env.HARD_WALL_COOLDOWN_MS ?? String(6 * 60 * 60 * 1000));
const hardWalledUntil = new Map<string, number>();
function markHardWalled(jobKey: string): void {
  hardWalledUntil.set(jobKey, Date.now() + HARD_WALL_COOLDOWN_MS);
}
function hardWallRemainingMs(jobKey: string): number {
  const until = hardWalledUntil.get(jobKey);
  if (!until) return 0;
  const left = until - Date.now();
  if (left <= 0) { hardWalledUntil.delete(jobKey); return 0; }
  return left;
}

async function processJob(shared: BrowserContext | null, item: QueueItem): Promise<void> {
  const wallLeft = hardWallRemainingMs(item.jobKey);
  if (wallLeft > 0) {
    // Skip without opening a browser or touching any cloud agent.
    await report(item.jobKey, 'Hoppar över — parkerad',
      `Fastnade på inloggning/CAPTCHA tidigare; återförsöker om ~${Math.round(wallLeft / 60000)} min. Koppla sessionen (Profil → Inloggningar) så går den igenom direkt.`);
    await reportTask(item, 'BLOCKED_HUMAN', 'HARD_WALL_COOLDOWN', { provider: providerForUrl(item.applyUrl) });
    return;
  }
  console.log(`[${stamp()}] [job ${item.jobKey}] ${item.title} @ ${item.company} → ${item.applyUrl}`);
  await reportTask(item, 'BROWSER_RUNNING', 'STARTING', { provider: providerForUrl(item.applyUrl) });

  // Tiered apply router: local Playwright is the cheap default; Browserbase is a
  // premium fallback for blocked providers, cloud-required runs, or later retries.
  const browserRuntime = chooseBrowserRuntime(item);
  const browserbaseEscalated = (item.phase ?? '').startsWith('ESCALATE_BROWSERBASE');
  let perJob: Session | null = null;
  let context: BrowserContext;
  if (browserRuntime === 'browserbase' && REQUIRE_BROWSERBASE && !useBrowserbase) {
    const reason = 'browserbase_not_configured';
    console.log(`[job ${item.jobKey}] Browserbase is required but BROWSERBASE_API_KEY is missing.`);
    await report(item.jobKey, 'Apply-browser ej konfigurerad', 'Production kräver Browserbase med persistent cookies/login för externa formulär.');
    await reportFailed(item.jobKey, reason);
    await reportTask(item, item.applyTaskId ? 'FAILED' : 'RETRY_SCHEDULED', 'BROWSERBASE_NOT_CONFIGURED', {
      provider: providerForUrl(item.applyUrl),
      lastError: reason,
    });
    return;
  }
  if (browserRuntime === 'browserbase') {
    if (!useBrowserbase || !item.contextId) {
      await report(
        item.jobKey,
        !useBrowserbase ? 'Browserbase saknas — använder lokal browser' : 'Browserbase-context saknas — använder lokal browser',
        'Tiered fallback till isolerad Playwright-profil.',
      );
      perJob = await acquire(true, undefined, 'local', localProfileKey(item));
      context = perJob.context;
    } else {
      try {
        perJob = await acquire(true, item.contextId, 'browserbase', item.userId ?? item.jobKey);
        context = perJob.context;
      } catch (error) {
        const acquireError = browserbaseAcquirePhase(error);
        await report(
          item.jobKey,
          browserbaseEscalated ? acquireError.title : `${acquireError.title} — faller tillbaka lokalt`,
          browserbaseEscalated
            ? 'Svårt fall kräver Browserbase/agent-läge. Väntar i stället för att bränna lokala försök.'
            : acquireError.message,
        );
        await deadLetter(item.jobKey, acquireError.phase.toLowerCase(), acquireError.message, {
          applyUrl: item.applyUrl,
          provider: providerForUrl(item.applyUrl),
          browserbaseContextId: item.contextId,
          browserbaseEscalated,
        });
        await reportTask(item, 'RETRY_SCHEDULED', acquireError.phase, {
          provider: providerForUrl(item.applyUrl),
          lastError: acquireError.message,
        });
        if (browserbaseEscalated && acquireError.phase !== 'BROWSERBASE_QUOTA_EXHAUSTED') return;
        perJob = await acquire(true, undefined, 'local', localProfileKey(item));
        context = perJob.context;
      }
    }
  } else if (shared) {
    context = shared;
  } else {
    perJob = await acquire(true, undefined, 'local', localProfileKey(item));
    context = perJob.context;
  }

  let page = await context.newPage();
  let stagehand: StagehandClient | null = null;
  try {
    // Cloud → pass the Browserbase session; local → createStagehandClient attaches
    // to this worker's own Chromium via CDP (stagehandLocalReady gates it).
    stagehand = await createStagehandClient(browserRuntime === 'browserbase' ? perJob : null, item);
    await reportTask(item, 'BROWSER_RUNNING', 'CHECKING_BROWSER_HEALTH', {
      provider: providerForUrl(item.applyUrl),
      liveViewUrl: perJob?.liveViewUrl,
      browserSessionId: perJob?.sessionId,
    });
    const providerHealth = healthForApplyUrl(item);
    if (providerHealth) {
      await report(item.jobKey, 'Kontrollerar inloggad browser', `${providerHealth.provider}: ${providerHealth.status}`);
      if (providerHealth.status === 'logged_in') {
        await report(item.jobKey, `${providerHealth.provider} inloggad`, 'Fortsätter med samma browser-session.');
      }
      if (providerHealth.status === 'logged_out' && item.applyAccount?.email && item.applyAccount?.password) {
        await report(item.jobKey, `${providerHealth.provider} ej inloggad`, 'Workern fortsätter till ansökan och försöker login/skapa konto automatiskt.');
      }
      if (providerHealth.status === 'blocked') {
        await report(item.jobKey, `${providerHealth.provider} health-check blockerad`, 'Ignorerar health-check och försöker ansökningssidan direkt.');
      }
      if (providerHealth.status === 'logged_out' && (!item.applyAccount?.email || !item.applyAccount?.password)) {
        await report(item.jobKey, `${providerHealth.provider} ej inloggad`, 'Apply-konto saknar uppgifter; workern försöker ändå fylla det den kan.');
      }
    }

    const targetApplyUrl = normalizeApplyUrl(item.applyUrl);
    // Natural session: inject the candidate's OWN cookies (she logged in once in a
    // live window) so the worker applies as her, already logged in — free, local,
    // no password automation. Best-effort; a bad cookie never blocks the apply.
    try {
      const sessionProvider = providerForUrl(item.applyUrl);
      const resp = await api<{ cookies: BrowserCookie[] }>(`/api/worker/apply-session?jobKey=${encodeURIComponent(item.jobKey)}&provider=${encodeURIComponent(sessionProvider)}`, { method: 'GET' });
      const cookies = (resp.cookies ?? []).filter((c) => c && c.name && c.domain);
      if (cookies.length > 0) {
        await page.context().addCookies(cookies as Parameters<BrowserContext['addCookies']>[0]);
        await report(item.jobKey, 'Använder din inloggade session', `${cookies.length} cookies (${sessionProvider}) — ansöker som dig`);
      }
    } catch {
      // no stored session for this portal, or cookie shape rejected — carry on.
    }
    await report(item.jobKey, `Öppnade webbläsaren (${browserRuntime === 'browserbase' && perJob?.sessionId ? 'Browserbase' : 'lokal Chromium'})`, targetApplyUrl);
    // Fail-safe: retry transient page loads with backoff before giving up.
    let loaded = false;
    for (let attempt = 0; attempt <= MAX_RETRIES && !loaded; attempt++) {
      try {
        await page.goto(targetApplyUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        loaded = true;
      } catch (e) {
        if (attempt === MAX_RETRIES) {
          const msg = e instanceof Error ? e.message : 'error';
          console.log(`[job ${item.jobKey}] page load failed after ${MAX_RETRIES + 1} tries — skipping.`);
          await deadLetter(item.jobKey, 'page_load', `page load failed after ${MAX_RETRIES + 1} tries: ${msg}`, { applyUrl: item.applyUrl });
          await reportFailed(item.jobKey, `page load: ${msg}`);
          await reportTask(item, 'RETRY_SCHEDULED', 'PAGE_LOAD_FAILED', {
            provider: providerForUrl(item.applyUrl),
            lastError: msg,
          });
          return;
        }
        await report(item.jobKey, `Sidan svarade inte — försöker igen (${attempt + 1}/${MAX_RETRIES})`);
        await sleep(2000 * (attempt + 1));
      }
    }
    await report(item.jobKey, 'Öppnade ansökningssidan');

    // Self-improving engine order: skip Stagehand-first on providers where it has
    // repeatedly failed without a single success — the deterministic path starts
    // instead, and the stats keep updating so the decision heals
    // itself if the portal changes.
    const firstProviderStats = item.engineStats?.[providerForUrl(item.applyUrl)]?.stagehand;
    const stagehandDiscouraged = Boolean(firstProviderStats && firstProviderStats.ok === 0 && firstProviderStats.fail >= 3);
    if (stagehandDiscouraged) {
      await report(item.jobKey, 'Erfarenhet styr motorvalet', `Stagehand har ${firstProviderStats!.fail} misslyckanden utan träff på ${providerForUrl(item.applyUrl)} — börjar deterministiskt istället.`);
    }
    if (STAGEHAND_OWNED_FIRST && !stagehandDiscouraged) {
      const firstProvider = providerForUrl(item.applyUrl);
      const ownedFirst = await runLocalStagehandOwnedFullApply({
        item,
        provider: firstProvider,
        stageReport: [],
        reason: 'STAGEHAND_OWNED_FIRST',
      });
      if (ownedFirst.submitted) return;
      // Duplicate-apply guard: a clicked-but-unverified submit means the application
      // may already be in — a fresh re-apply engine must NOT run after that.
      // Mark unverified and stop the chain here.
      if (ownedFirst.clickedSubmit) {
        await report(item.jobKey, 'Lokal Stagehand klickade submit men verifierade inte', ownedFirst.reason ?? 'Fortsätter inte blint för att undvika dubbelansökan.');
        await api('/api/worker/unverified-submission', {
          method: 'POST',
          body: JSON.stringify({
            jobKey: item.jobKey,
            externalRef: targetApplyUrl,
            reason: ownedFirst.reason ?? 'local Stagehand clicked submit but no portal confirmation was detected',
          }),
        }).catch(() => {});
        await reportTask(item, 'SUBMIT_UNVERIFIED', 'LOCAL_STAGEHAND_FIRST_UNVERIFIED', {
          provider: firstProvider,
          lastError: ownedFirst.reason ?? 'local Stagehand clicked submit but no portal confirmation was detected',
        });
        return;
      }
      if (ownedFirst.attempted && isHardVerificationBlockerText(ownedFirst.reason)) {
        await stopForHardVerificationBlocker({
          item,
          page,
          provider: firstProvider,
          stageReport: [],
          reason: ownedFirst.reason ?? 'email_or_human_verification_required',
          phase: 'EMAIL_OR_HUMAN_VERIFICATION_REQUIRED',
        });
        return;
      }
      const skyvernSecond = await runSkyvernFallback({
        item,
        provider: firstProvider,
        stageReport: [],
        reason: ownedFirst.reason
          ? `Stagehand-first did not verify: ${ownedFirst.reason}`
          : 'Stagehand-first did not produce a verified submit',
      });
      if (skyvernSecond.submitted || skyvernSecond.clickedSubmit) return;
      if (ownedFirst.attempted) {
        await report(item.jobKey, 'Agentkedjan gav ingen verifierad submit', 'Fortsätter med Playwright-verifiering och provider-specifika fallbacks.');
      }
    }

    // Multi-step external applications: keep moving through "apply/next" pages,
    // fill each step, and only park when the worker reaches either a human
    // blocker or the final submit gate.
    const allFilled: FilledField[] = [];
    const allMissing: MissingField[] = [];
    const stageReport: StageReport[] = [];
    let provider = 'Generic';
    let zeroFieldApplyClicks = 0;
    let consecutiveEmptyFormSteps = 0;
    const repeatedStepSignatures = new Map<string, number>();

    for (let step = 1; step <= MAX_FORM_STEPS; step++) {
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(step === 1 ? 2500 : 1200);
      await acceptConsent(page);
      await page.waitForTimeout(500);

      const classification = await classifyPage(page);
      provider = classification.provider;
      await report(item.jobKey, `Analyserar sida ${step}`, `${classification.provider} · ${classification.pageKind}`);

      if (classification.pageKind === 'confirmation') {
        await api('/api/worker/submitted', {
          method: 'POST',
          body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
        });
        await reportTask(item, 'SUBMITTED_VERIFIED', 'ALREADY_CONFIRMED', {
          provider,
          stageReport,
        });
        await report(item.jobKey, 'Ansökan verkar redan vara mottagen', page.url());
        return;
      }

      if (classification.blockers.includes('captcha') || classification.blockers.includes('login')) {
        const captcha = classification.blockers.includes('captcha');
        let captchaCleared = false;
        if (captcha && perJob?.sessionId && BROWSERBASE_CAPTCHA_WAIT_MS > 0) {
          await report(item.jobKey, 'Browserbase försöker lösa CAPTCHA', `${Math.round(BROWSERBASE_CAPTCHA_WAIT_MS / 1000)}s max`);
          const deadline = Date.now() + BROWSERBASE_CAPTCHA_WAIT_MS;
          while (Date.now() < deadline) {
            await page.waitForTimeout(3000);
            const refreshed = await classifyPage(page);
            if (!refreshed.blockers.includes('captcha')) {
              await report(item.jobKey, 'CAPTCHA passerad av Browserbase-sessionen', 'Fortsätter i samma browser.');
              await reportTask(item, 'BROWSER_RUNNING', 'CAPTCHA_AUTOSOLVED', {
                provider: refreshed.provider,
                liveViewUrl: perJob?.liveViewUrl,
                browserSessionId: perJob?.sessionId,
                stageReport,
              });
              captchaCleared = true;
              break;
            }
          }
        }
        if (captchaCleared) continue;
        if (captcha) {
          if (SKYVERN_ENABLED) {
            await report(item.jobKey, 'CAPTCHA upptäckt — molnagent försöker', `${provider} · andra automationslagret`);
            const skyvern = await runSkyvernFallback({
              item,
              provider,
              stageReport,
              reason: 'CAPTCHA detected by page classifier',
            });
            if (skyvern.submitted || skyvern.clickedSubmit) return;
          }
          await report(item.jobKey, 'CAPTCHA/robot-kontroll upptäckt', 'Molnfallback är avstängd; jobbet återköas med lokal diagnostik.');
          await reportTask(item, 'RETRY_SCHEDULED', 'CAPTCHA_LOCAL_RETRY', {
            provider,
            stageReport,
            lastError: 'captcha_or_robot_check_detected',
          });
          return;
        }
        let authReason = '';
        if (!captcha) {
          await report(item.jobKey, 'Försöker login/konto automatiskt', `${provider} · ${item.applyAccount?.autoCreate ? 'konto-skapande tillåtet' : 'login först'}`);
          const auth = await attemptAccountAutomation(page, item);
          if (auth.status === 'continued') {
            await report(item.jobKey, 'Login/konto klart — fortsätter', auth.reason);
            continue;
          }
          if (auth.reason === 'auth_fields_not_found') {
            await report(item.jobKey, 'Ignorerar falskt login-spår', 'Hittade inga synliga auth-fält; fortsätter analysera sidan som vanlig ansökan.');
            classification.blockers = classification.blockers.filter((blocker) => blocker !== 'login');
          } else {
            authReason = auth.reason;
            await report(item.jobKey, 'Login/konto kräver mänskligt steg', auth.reason);
          }
        }
        if (!captcha && !classification.blockers.includes('login')) {
          // Hidden auth widgets often leave password inputs in the DOM. They are
          // not a real blocker; continue to extract fields/apply actions below.
        } else {
        const authNeedsCaptchaSolver = /captcha|robot|verify you are human|human_verification_required/i.test(authReason);
        if (!captcha && authNeedsCaptchaSolver) {
          if (SKYVERN_ENABLED) {
            await report(item.jobKey, 'Login/konto träffade robot-kontroll — molnagent försöker', `${provider} · ${authReason || 'captcha_or_robot_check'}`);
            const skyvern = await runSkyvernFallback({
              item,
              provider,
              stageReport,
              reason: `Auth flow CAPTCHA/robot check: ${authReason || 'captcha_or_robot_check'}`,
            });
            if (skyvern.submitted || skyvern.clickedSubmit) return;
            await report(item.jobKey, 'Molnagent kunde inte lösa robot-kontrollen', `${skyvern.reason || 'okänt fel'} — jobbet återförsöks.`);
          } else {
            await report(item.jobKey, 'Robot-kontroll upptäckt i login', 'Molnfallback är avstängt; jobbet återförsöks.');
          }
          // CAPTCHA/robot checks during login must be solved by Skyvern, never become a human waitpoint.
          await reportTask(item, 'RETRY_SCHEDULED', 'CAPTCHA_LOGIN_RETRY', {
            provider,
            stageReport,
            lastError: `${authReason || 'captcha_or_robot_check'} — skyvern_required`,
          });
          return;
        }
        const hardAuth = /human_verification_required|verification|verifiering|2fa|mfa|bankid|magic link|code|kod|robot/i.test(authReason);
        if (!captcha && !hardAuth) {
          const reason = `login/account automation did not progress (${authReason || 'auth_needs_retry'})`;
          await report(item.jobKey, 'Login/konto kunde inte slutföras autonomt', reason);
          await softEscalate({
            item,
            phase: 'LOGIN_ACCOUNT_AUTOMATION_RETRY',
            reason,
            page,
            provider,
            stageReport,
            diagnostics: { authReason },
          });
          return;
        }
        const reason = captcha
          ? 'CAPTCHA eller bot-kontroll kräver mänskligt steg'
          : `Inloggning, konto eller e-postverifiering krävs i ansökningsflödet (${authReason || 'auth_needs_human'})`;
        const authIsEmailVerification = /email_or_2fa|verification|verifiering|2fa|mfa|magic link|code|kod|e-?post|sms/i.test(authReason);
        const hasLiveView = Boolean(perJob?.liveViewUrl);

        // CAPTCHA/robot checks should never become human waitpoints; Skyvern owns that layer.
        if (captcha) {
          await report(item.jobKey, 'CAPTCHA/robot-kontroll pausade inte av Skyvern', 'Jobbet återförsöks så att Skyvern kan försöka igen.');
          await reportTask(item, 'RETRY_SCHEDULED', 'CAPTCHA_SKYVERN_RETRY', {
            provider,
            stageReport,
            lastError: reason,
          });
          return;
        }

        await report(
          item.jobKey,
          authIsEmailVerification ? 'Väntar på verifieringskod/magic-link' : 'Pausad för inloggning',
          hasLiveView ? 'Öppna live browser och tryck Done när det är löst.' : reason,
        );
        const waitpointId = await parkWaitpoint({
          item,
          kind: 'ANSWER_QUESTION',
          summary: authIsEmailVerification
            ? `${reason}. Klistra in verifieringskoden/magic-länken från din e-post här, så kör workern om med den. (Slipper du helt om du loggar in på "${provider}" i Profil → Inloggningar en gång.)`
            : `${reason}. BÄSTA LÖSNINGEN: logga in på "${provider}" en gång i Profil → Inloggningar — din session sparas och agenten ansöker som dig utan att fastna på login igen. Alternativt: öppna live browser, lös steget och tryck Done.`,
          filled: allFilled,
          missing: [{
            label: authIsEmailVerification ? 'Verifieringskod eller magic link från e-post/SMS' : 'Login/konto',
            reason: authReason || 'auth_automation_needs_human',
            required: true,
          }],
          provider,
          stageReport,
          liveViewUrl: perJob?.liveViewUrl,
          browserSessionId: perJob?.sessionId,
        });
        markHardWalled(item.jobKey); // don't re-run this CAPTCHA/login wall every cycle
        await reportTask(item, 'BLOCKED_HUMAN', captcha ? 'CAPTCHA_HANDOFF' : 'LOGIN_HANDOFF', {
          provider,
          liveViewUrl: perJob?.liveViewUrl,
          browserSessionId: perJob?.sessionId,
          stageReport,
          lastError: reason,
        });

        if (!waitpointId || !hasLiveView) return;

        const status = await waitForWaitpointResolution(item.jobKey, waitpointId);
        if (status === 'RESOLVED') {
          await report(item.jobKey, captcha ? 'CAPTCHA löst — fortsätter' : 'Inloggning klar — fortsätter');
          await reportTask(item, 'BROWSER_RUNNING', captcha ? 'RESUMED_AFTER_CAPTCHA' : 'RESUMED_AFTER_LOGIN', {
            provider,
            liveViewUrl: perJob?.liveViewUrl,
            browserSessionId: perJob?.sessionId,
            stageReport,
          });
          continue;
        }
        if (status === 'EXPIRED') {
          await report(item.jobKey, 'Mänskligt steg löpte ut', 'Jobbet ligger kvar som waitpoint.');
          return;
        }
        await report(item.jobKey, 'Mänskligt steg väntar fortfarande', 'Sessionen stängs; jobbet kan fortsätta från kön när waitpointen är löst.');
        return;
        }
      }

      // Consent walls (Synsam et al.) hide both the form AND any "job removed"
      // message — dismiss before reading, or every step looks empty.
      if (await dismissCookieBanner(page)) {
        await report(item.jobKey, 'Cookie-banner hanterad', 'Stängde samtyckesdialogen innan formulärläsning.');
        await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
        await page.waitForTimeout(1500);
      }
      let { fields, handles, fileHandles } = await extractFields(page);
      if (fields.length === 0 && fileHandles.length === 0) {
        // SPA portals render fields late — wait them out before judging the form
        // empty (this was the Teamtailor "empty form loop": reading too early,
        // escalating for nothing).
        await report(item.jobKey, 'Formuläret tomt — väntar på sen rendering…');
        const appeared = await waitForAnyFormField(page, 12_000);
        if (appeared) ({ fields, handles, fileHandles } = await extractFields(page));
      }
      await report(item.jobKey, `Läste steg ${step}`, `${fields.length} fält, ${fileHandles.length} filuppladdning(ar)`);
      if (fields.length === 0 && fileHandles.length === 0) {
        consecutiveEmptyFormSteps++;
      } else {
        consecutiveEmptyFormSteps = 0;
      }

      if (fields.length === 0 && fileHandles.length === 0) {
        if (consecutiveEmptyFormSteps >= 3) {
          const reason = `${classification.provider} showed ${consecutiveEmptyFormSteps} consecutive empty form steps`;
          await report(item.jobKey, classification.provider === 'Teamtailor' ? 'Teamtailor-formulär laddade inte fält' : 'Tomt formulär upprepat — eskalerar', reason);
          if (classification.provider === 'Teamtailor' && await tryEmailFallback(item, page, provider, stageReport)) return;
          await softEscalate({
            item,
            phase: classification.provider === 'Teamtailor' ? 'TEAMTAILOR_EMPTY_FORM_LOOP' : 'GENERIC_EMPTY_FORM_LOOP',
            reason,
            page,
            provider,
            stageReport,
            diagnostics: { classification, consecutiveEmptyFormSteps, currentUrl: page.url() },
          });
          return;
        }
        const embedded = await extractEmbeddedApplicationInfo(page);
        if (embedded.closed) {
          const detail = embedded.applicationUrl
            ? `Portalen säger att jobbet är stängt. Hittad ansökningslänk: ${embedded.applicationUrl}`
            : 'Portalen säger att jobbet inte tar emot ansökningar.';
          await report(item.jobKey, 'Jobbet är stängt — autopilot går vidare', detail);
          await reportSkipped(item.jobKey, 'JOB_CLOSED', detail);
          await reportTask(item, 'SKIPPED', 'JOB_CLOSED', {
            provider,
            stageReport,
            lastError: 'job_closed_not_accepting_applications',
          });
          return;
        }
        if (embedded.applicationUrl && embedded.applicationUrl !== page.url()) {
          if (/^mailto:/i.test(embedded.applicationUrl)) {
            await report(item.jobKey, 'Hittade e-postansökan i sidan', embedded.applicationUrl);
            await applyDiscoveredEmail(item, embedded.applicationUrl, provider, stageReport);
            return;
          }
          await report(item.jobKey, 'Hittade inbäddad ansökningslänk', embedded.applicationUrl);
          await page.goto(normalizeApplyUrl(embedded.applicationUrl), { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(async (e) => {
            await report(item.jobKey, 'Inbäddad ansökningslänk svarade inte', e instanceof Error ? e.message : String(e));
          });
          continue;
        }

        if (await hasAction(page, NEXT_ACTIONS)) {
          await report(item.jobKey, `Steg ${step} klart — fortsätter`);
          await clickAction(page, NEXT_ACTIONS);
          await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          await page.waitForTimeout(1200);
          continue;
        }

        const beforeUrl = page.url();
        const popupPromise = page.waitForEvent('popup', { timeout: 8000 }).catch(() => null);
        const clicked = await clickAction(page, INITIAL_APPLY_ACTIONS);
        const popup = await popupPromise;
        if (clicked) {
          if (popup) {
            await report(item.jobKey, 'Ansökningsknappen öppnade ny flik', popup.url());
            await popup.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
            await page.close().catch(() => {});
            page = popup;
            continue;
          }
          await report(item.jobKey, 'Hittade ansökningsknapp — går vidare');
          await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          await waitForAnyFormField(page, 8000).catch(() => false);
          const postClickFields = await countFillableFields(page);
          if (postClickFields === 0) {
            zeroFieldApplyClicks++;
          } else {
            zeroFieldApplyClicks = 0;
          }
          if (zeroFieldApplyClicks >= 2) {
            const reason = `apply action repeated ${zeroFieldApplyClicks} times but no form fields appeared`;
            await report(item.jobKey, 'Ansökningsknapp fastnade utan formulär', reason);
            await softEscalate({
              item,
              phase: 'APPLY_BUTTON_LOOP_NO_FIELDS',
              reason,
              page,
              provider,
              stageReport,
              diagnostics: { classification, postClickFields, zeroFieldApplyClicks },
            });
            return;
          }
          if (page.url() === beforeUrl && postClickFields === 0) {
            const reason = 'apply button clicked but no navigation, popup, or form appeared';
            await report(item.jobKey, 'Ansökningsknapp gav ingen ny sida', reason);
            await softEscalate({
              item,
              phase: 'APPLY_BUTTON_NO_PROGRESS',
              reason,
              page,
              provider,
              stageReport,
              diagnostics: { classification },
            });
            return;
          }
          continue;
        }

        const assisted = await stagehandAssist({
          stagehand,
          page,
          item,
          purpose: 'find_form',
          provider,
          detail: classification.pageKind,
        });
        if (assisted.progressed) continue;

        if (/send-cv|apply|application|candidate/i.test(page.url()) && step < MAX_FORM_STEPS) {
          if (/careers\.oniverse\.it\/en-US\/carriere\/send-cv/i.test(page.url())) {
            const fixedUrl = page.url().replace('/en-US/', '/en-GB/');
            await report(item.jobKey, 'Byter Oniverse-språk för formuläret', fixedUrl);
            await page.goto(fixedUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
          }
          await report(item.jobKey, 'Väntar på formulärfält', page.url());
          await waitForAnyFormField(page, 10_000).catch(() => false);
          await page.waitForTimeout(1000);
          continue;
        }

        const reason = classification.pageKind === 'external_listing'
          ? 'hittade jobbannons men ingen fungerande ansökningsknapp'
          : 'no fillable form found';
        await report(item.jobKey, 'Stötte på ett hinder', reason);
        // Before giving up on a formless page, try to COMPLETE by email (page or ad
        // contains a contact address) — this converts NO_FORM_FOUND into a real
        // emailed application instead of a dead end.
        if (await tryEmailFallback(item, page, provider, stageReport)) return;
        await softEscalate({
          item,
          phase: 'NO_FORM_FOUND',
          reason,
          page,
          provider,
          stageReport,
          diagnostics: { classification },
        });
        return;
      }

      let answers: FieldAnswer[];
      try {
        const mapped = await api<{ answers: FieldAnswer[] }>(
          '/api/worker/map-fields',
          { method: 'POST', body: JSON.stringify({ jobKey: item.jobKey, fields, page: { url: page.url(), provider, step } }) },
        );
        answers = mapped.answers;
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'field_mapping_failed';
        await report(item.jobKey, 'Formulärmappning misslyckades', reason);
        const delegated = await stagehandAssist({
          stagehand,
          page,
          item,
          purpose: 'full_apply',
          provider,
          detail: `field mapping failed: ${reason}`,
        });
        if (delegated.attempted) {
          await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
          await page.waitForTimeout(2000);
          if (await verifySubmitted(page, page.url())) {
            await api('/api/worker/submitted', {
              method: 'POST',
              body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
            });
            await reportTask(item, 'SUBMITTED_VERIFIED', 'SUBMITTED_VERIFIED_AFTER_MAPPING_FAILURE_AGENT', {
              provider,
              stageReport,
            });
            await report(item.jobKey, 'Skickade ansökan (bekräftad via Browserbase-agent)', page.url());
            return;
          }
          const refreshed = await extractFields(page);
          fields = refreshed.fields;
          handles = refreshed.handles;
          fileHandles = refreshed.fileHandles;
          if (fields.length > 0 || fileHandles.length > 0) {
            await report(item.jobKey, 'Fortsätter efter agentåterhämtning', `${fields.length} fält, ${fileHandles.length} filuppladdning(ar)`);
            continue;
          }
        }
        const missing = fields
          .filter((field) => field.required)
          .map((field) => ({
            label: field.label || field.name,
            name: field.name,
            reason: 'ai_mapping_failed',
            required: true,
          }));
        await softEscalate({
          item,
          phase: 'FIELD_MAPPING_FAILED',
          reason,
          page,
          provider,
          stageReport,
          diagnostics: { missing },
        });
        return;
      }
      let fillResult = await fill(handles, fields, answers);
      let sweepCount = await autonomousDomSweep(page, item);
      if (sweepCount) await report(item.jobKey, 'Autonom efterfyllning', `${sweepCount} standardfält/samtycken/dropdowns`);
      allFilled.push(...fillResult.filled.map((f) => ({ ...f, label: `Steg ${step}: ${f.label}` })));
      let domMissing = await requiredStillMissing(page);
      await report(
        item.jobKey,
        `Fyllde ${fillResult.filled.length} av ${fields.length} fält`,
        domMissing.length ? `${domMissing.length} saknas efter kontroll` : summarizeFilled(fillResult.filled),
      );

      if (fields.length > 0 && fillResult.filled.length === 0) {
        const localAnswers = localBestEffortAnswers(item, fields);
        const localFill = await fill(handles, fields, localAnswers);
        if (localFill.filled.length) {
          fillResult.filled.push(...localFill.filled);
          allFilled.push(...localFill.filled.map((f) => ({ ...f, label: `Steg ${step} lokal fallback: ${f.label}` })));
          await report(item.jobKey, 'Lokal superagent fyllde fallbackfält', summarizeFilled(localFill.filled) ?? `${localFill.filled.length} av ${fields.length} fält`);
        }
        const secondSweep = await autonomousDomSweep(page, item);
        if (secondSweep) {
          sweepCount += secondSweep;
          await report(item.jobKey, 'Autonom efterfyllning efter lokal fallback', `${secondSweep} standardfält/samtycken/dropdowns`);
        }
        domMissing = await requiredStillMissing(page);
      }

      if (stagehand && (fillResult.filled.length === 0 || domMissing.length > 0) && !requiresHumanTruth(domMissing)) {
        const assisted = await stagehandAssist({
          stagehand,
          page,
          item,
          purpose: fillResult.filled.length === 0 ? 'full_apply' : 'fill_missing',
          provider,
          detail: fillResult.filled.length === 0
            ? 'deterministic fill produced 0 filled fields'
            : `${domMissing.length} required field(s) still empty after deterministic fill`,
        });
        if (assisted.attempted) {
          await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
          await page.waitForTimeout(1500);
          if (await verifySubmitted(page, page.url())) {
            await api('/api/worker/submitted', {
              method: 'POST',
              body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
            });
            await reportTask(item, 'SUBMITTED_VERIFIED', 'SUBMITTED_VERIFIED_DURING_AGENT_FILL', {
              provider,
              stageReport,
            });
            await report(item.jobKey, 'Skickade ansökan (bekräftad via Browserbase-agent)', page.url());
            return;
          }
          const refreshed = await extractFields(page);
          fields = refreshed.fields;
          handles = refreshed.handles;
          fileHandles = refreshed.fileHandles;
          const retryMapped = await api<{ answers: FieldAnswer[] }>(
            '/api/worker/map-fields',
            { method: 'POST', body: JSON.stringify({ jobKey: item.jobKey, fields, page: { url: page.url(), provider, step, retry: true } }) },
          ).catch(() => null);
          if (retryMapped?.answers?.length) {
            fillResult = await fill(handles, fields, retryMapped.answers);
            if (fillResult.filled.length) {
              allFilled.push(...fillResult.filled.map((f) => ({ ...f, label: `Steg ${step} retry: ${f.label}` })));
              await report(item.jobKey, 'Fyllde efter agentåterhämtning', `${fillResult.filled.length} av ${fields.length} fält`);
            }
          }
          sweepCount = await autonomousDomSweep(page, item);
          if (sweepCount) await report(item.jobKey, 'Autonom efterfyllning efter agent', `${sweepCount} standardfält/samtycken/dropdowns`);
          domMissing = await requiredStillMissing(page);
        }
      }

      const cvUploaded = await uploadCv(item.jobKey, fileHandles, page).catch(() => 0);
      if (cvUploaded) {
        allFilled.push({ label: `Steg ${step}: CV`, value: 'uppladdat' });
        await report(item.jobKey, 'Laddade upp CV', `${cvUploaded}/${fileHandles.length} fält`);
        const cvReady = await stabilizeAfterCvUpload(page);
        await report(
          item.jobKey,
          cvReady.nextReady ? 'CV-steg klart — nästa är aktiv' : 'CV uppladdat men nästa blev inte aktiv',
          `${cvReady.radioChecked} radio/samtycke valt`,
        );
      }
      if (fileHandles.length > 0 && cvUploaded === 0) {
        allMissing.push({ label: 'CV', reason: 'cv_upload_failed_or_missing', required: true });
      }

      if (stagehand && !requiresHumanTruth(domMissing)) {
        const assisted = await stagehandAssist({
          stagehand,
          page,
          item,
          purpose: 'prepare_form',
          provider,
          detail: `${fields.length} fields before submit/next`,
        });
        if (assisted.attempted) {
          const afterAssistSweep = await autonomousDomSweep(page, item);
          if (afterAssistSweep) await report(item.jobKey, 'Autonom efterfyllning efter Playground', `${afterAssistSweep} standardfält/samtycken/dropdowns`);
          domMissing = await requiredStillMissing(page);
        }
      }

      if (domMissing.length > 0 && !requiresHumanTruth(domMissing)) {
        const aggressiveFilled = await aggressiveAutofillRequired(page);
        if (aggressiveFilled.length) {
          fillResult.filled.push(...aggressiveFilled);
          allFilled.push(...aggressiveFilled.map((f) => ({ ...f, label: `Steg ${step} aggressiv fallback: ${f.label}` })));
          await report(
            item.jobKey,
            'Aggressiv superagent fyllde obligatoriska fält',
            summarizeFilled(aggressiveFilled) ?? `${aggressiveFilled.length} fält`,
          );
          const afterAggressiveSweep = await autonomousDomSweep(page, item);
          if (afterAggressiveSweep) {
            sweepCount += afterAggressiveSweep;
            await report(item.jobKey, 'Autonom efterfyllning efter aggressiv fallback', `${afterAggressiveSweep} standardfält/samtycken/dropdowns`);
          }
          domMissing = await requiredStillMissing(page);
        }
      }
      allMissing.push(...domMissing);

      const stepMissing = domMissing.length + (fileHandles.length > 0 && cvUploaded === 0 ? 1 : 0);
      const stepFilledCount = fillResult.filled.length + sweepCount + cvUploaded;
      stageReport.push({
        step,
        url: page.url(),
        provider,
        pageKind: classification.pageKind,
        fields: fields.length,
        uploads: fileHandles.length,
        missing: stepMissing,
      });

      if (fields.length > 0 && stepFilledCount === 0 && stepMissing === 0) {
        await report(item.jobKey, 'Inga obligatoriska fält kvar — fortsätter', `${fields.length} synliga fält behövde ingen säker fyllning på detta steg`);
      }

      if (fields.length > 0 && stepFilledCount === 0 && stepMissing > 0) {
        const missing = fields.map((field) => ({
          label: field.label || field.name,
          name: field.name,
          reason: 'no_answer_generated_or_field_not_fillable',
          required: Boolean(field.required),
        }));
        const reason = `0 of ${fields.length} detected field(s) filled; refusing to advance blindly`;
        await report(item.jobKey, 'Fyllning misslyckades — går inte vidare blint', reason);
        await softEscalate({
          item,
          phase: 'ZERO_FIELDS_FILLED',
          reason,
          page,
          provider,
          stageReport,
          diagnostics: { missing, fields },
        });
        return;
      }

      if (stepMissing > 0) {
        const reason = `${stepMissing} required field(s) missing`;
        await report(item.jobKey, requiresHumanTruth(allMissing) ? 'Behöver sann information' : 'Obligatoriska fält saknas', reason);
        // Grow the Profile tab: record reusable fields we couldn't answer so the
        // user fills them once and future applications reuse the answer.
        await requestProfileFields(item.jobKey, domMissing);
        if (requiresHumanTruth(allMissing)) {
          await parkWaitpoint({
            item,
            kind: 'ANSWER_QUESTION',
            summary: `Workern saknar sann information som inte bör gissas. Fyll i detta en gång så kan profilen återanvända svaret framåt.`,
            filled: allFilled,
            missing: allMissing,
            provider,
            stageReport,
          });
          await reportTask(item, 'BLOCKED_HUMAN', 'MISSING_TRUTHFUL_INFORMATION', {
            provider,
            stageReport,
            lastError: reason,
          });
        } else {
          const assisted = await stagehandAssist({
            stagehand,
            page,
            item,
            purpose: 'fill_missing',
            provider,
            detail: reason,
          });
          if (assisted.progressed) {
            const stillMissing = await requiredStillMissing(page);
            if (stillMissing.length === 0) {
              await report(item.jobKey, 'Playground-assist fyllde saknade fält', 'Fortsätter ansökningsflödet.');
              continue;
            }
          }
          await softEscalate({
            item,
            phase: 'MISSING_REQUIRED_FIELDS',
            reason,
            page,
            provider,
            stageReport,
            diagnostics: { missing: allMissing },
          });
        }
        return;
      }

      const hasNext = await hasAction(page, NEXT_ACTIONS);
      const stepSignature = [
        page.url(),
        classification.provider,
        classification.pageKind,
        fields.length,
        fileHandles.length,
        stepFilledCount,
        stepMissing,
        hasNext ? 'next' : 'no-next',
      ].join('|');
      const signatureCount = (repeatedStepSignatures.get(stepSignature) ?? 0) + 1;
      repeatedStepSignatures.set(stepSignature, signatureCount);
      if (signatureCount >= 3 && stepFilledCount === 0 && stepMissing === 0 && hasNext) {
        const reason = `same empty form step repeated ${signatureCount} times (${fields.length} visible fields, no required fields filled)`;
        await report(item.jobKey, 'Tom steg-loop upptäckt', reason);
        await softEscalate({
          item,
          phase: 'EMPTY_FORM_STEP_LOOP',
          reason,
          page,
          provider,
          stageReport,
          diagnostics: {
            currentUrl: page.url(),
            fields,
            signatureCount,
          },
        });
        return;
      }
      if (hasNext) {
        await report(item.jobKey, `Steg ${step} klart — fortsätter`);
        await clickAction(page, NEXT_ACTIONS);
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        continue;
      }

      const hasSubmit = await hasSubmitCandidate(page);
      const canAuto = Boolean(item.autoSubmit) && allMissing.length === 0 && !classification.blockers.length;
      const submitNow = canAuto || Boolean(item.readyToSubmit);
      if (submitNow) {
        // Goal gate: never submit while a REQUIRED file field sits empty — re-run
        // the bulletproof CV attach (fresh sweep + native chooser) first, and if it
        // still can't be proven attached, treat CV as a missing required field.
        const requiredFileEmpty = await page.evaluate(() => {
          const visible = (el: Element) => {
            const r = el.getBoundingClientRect();
            const s = window.getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
          };
          return (Array.from(document.querySelectorAll('input[type=file]')) as HTMLInputElement[])
            .some((i) => (i.required || i.getAttribute('aria-required') === 'true' || /\*/.test(i.closest('label,div')?.textContent || ''))
              && (!i.files || i.files.length === 0)
              && (visible(i) || visible(i.closest('label,div,fieldset') ?? i)));
        }).catch(() => false);
        if (requiredFileEmpty) {
          const reattached = await uploadCv(item.jobKey, [], page).catch(() => 0);
          if (reattached > 0) {
            await report(item.jobKey, 'CV återbifogat före submit', 'Obligatoriskt filfält var tomt — löst innan ansökan skickas.');
          } else {
            allMissing.push({ label: 'CV (obligatorisk fil)', reason: 'required_file_not_attached', required: true });
            await report(item.jobKey, 'Obligatoriskt CV-fält kunde inte bevisas bifogat', 'Skickar inte halvfärdig ansökan — eskalerar istället.');
            await softEscalate({
              item,
              phase: 'REQUIRED_CV_NOT_ATTACHED',
              reason: 'required file input still empty after bulletproof re-attach',
              page,
              provider,
              stageReport,
              diagnostics: { missing: allMissing },
            });
            return;
          }
        }
        const claim = await api<{ ok: boolean; reason?: string }>('/api/worker/claim-submit', {
          method: 'POST',
          body: JSON.stringify({ jobKey: item.jobKey, auto: canAuto }),
        });
        if (claim.ok) {
          await report(item.jobKey, canAuto ? 'Skickar ansökan (autopilot)' : 'Skickar ansökan');
          // Audit snapshot: exactly which questions carry which answers at the
          // moment of submit — the quality receipt for the Slutrapport.
          const answers = await snapshotFormAnswers(page);
          if (answers.length) answerSnapshots.set(item.jobKey, answers);
          const beforeUrl = page.url();
          const submit = await clickSubmit(page);
          if (submit.clicked) {
            await report(item.jobKey, 'Submit klickad', submit.strategy);
            await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
            const verified = await verifySubmitted(page, beforeUrl);
            let softVerified = false;
            if (!verified) {
              softVerified = await softSubmitSuccess(page);
            }
            // Secondary first-party proof (privacy-first, no inbox): the portal's
            // own "Mina ansökningar" list in the same logged-in session.
            let listVerified = false;
            if (!verified && !softVerified && (await visibleValidationErrors(page)).length === 0) {
              listVerified = await verifyViaApplicationsList(page, item.title);
              if (listVerified) await report(item.jobKey, 'Verifierad via portalens ansökningslista', 'Jobbet syns under Mina ansökningar.');
            }
            if (verified || softVerified || listVerified) {
              await api('/api/worker/submitted', {
                method: 'POST',
                body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
              });
              await reportTask(item, 'SUBMITTED_VERIFIED', listVerified ? 'SUBMITTED_VERIFIED_APPLICATIONS_LIST' : softVerified ? 'SUBMITTED_FORM_CONSUMED' : 'SUBMITTED_VERIFIED', {
                provider,
                stageReport,
              });
              await report(item.jobKey, listVerified ? 'Skickade ansökan (bekräftad i ansökningslistan)' : softVerified ? 'Skickade ansökan (formuläret försvann — klart)' : 'Skickade ansökan (bekräftad)', page.url());
            } else {
              const validationErrors = await visibleValidationErrors(page);
              if (validationErrors.length > 0) {
                await report(item.jobKey, 'Submit stoppades av validering', validationErrors.join(' · ').slice(0, 260));
              }
              const repaired = await stagehandAssist({
                stagehand,
                page,
                item,
                purpose: validationErrors.length > 0 ? 'repair_after_submit' : 'submit',
                provider,
                detail: validationErrors.length > 0 ? validationErrors.join(' · ').slice(0, 240) : 'no success signal after first submit',
              });
              if (repaired.attempted) {
                await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
                await page.waitForTimeout(2000);
                const verifiedAfterRepair = await verifySubmitted(page, beforeUrl);
                if (verifiedAfterRepair) {
                  await api('/api/worker/submitted', {
                    method: 'POST',
                    body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
                  });
                  await reportTask(item, 'SUBMITTED_VERIFIED', validationErrors.length > 0 ? 'SUBMITTED_VERIFIED_AFTER_REPAIR' : 'SUBMITTED_VERIFIED_STAGEHAND', {
                    provider,
                    stageReport,
                  });
                  await report(item.jobKey, 'Skickade ansökan (bekräftad efter Playground)', page.url());
                  return;
                }
              }
              const delegated = await stagehandAssist({
                stagehand,
                page,
                item,
                purpose: 'full_apply',
                provider,
                detail: 'delegated Browserbase agent fallback after unverified submit',
              });
              if (delegated.attempted) {
                await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
                await page.waitForTimeout(2500);
                const verifiedAfterDelegation = await verifySubmitted(page, beforeUrl);
                if (verifiedAfterDelegation) {
                  await api('/api/worker/submitted', {
                    method: 'POST',
                    body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
                  });
                  await reportTask(item, 'SUBMITTED_VERIFIED', 'SUBMITTED_VERIFIED_DELEGATED_BROWSERBASE_AGENT', {
                    provider,
                    stageReport,
                  });
                  await report(item.jobKey, 'Skickade ansökan (bekräftad via Browserbase-agent)', page.url());
                  return;
                }
              }
              // Re-apply engines are only safe when the submit was DEMONSTRABLY
              // rejected (visible validation errors). "Clicked but silent" means the
              // application may already be in — re-applying risks a duplicate.
              if (validationErrors.length > 0) {
                const localOwned = await runLocalStagehandOwnedFullApply({
                  item,
                  provider,
                  stageReport,
                  reason: `submit validation unresolved: ${validationErrors.join(' · ').slice(0, 180)}`,
                });
                if (localOwned.submitted) return;
                if (!localOwned.clickedSubmit) {
                  const skyvern = await runSkyvernFallback({
                    item,
                    provider,
                    stageReport,
                    reason: localOwned.reason
                      ? `submit unverified after local Stagehand: ${localOwned.reason}`
                      : 'submit validation unresolved',
                  });
                  if (skyvern.submitted || skyvern.clickedSubmit) return;
                }
              }
              const finalValidationErrors = await visibleValidationErrors(page);
              if (finalValidationErrors.length > 0) {
                const finalMissing = await requiredStillMissing(page);
                const reason = `submit validation unresolved: ${finalValidationErrors.join(' · ').slice(0, 240)}`;
                await api('/api/worker/submit-failed', {
                  method: 'POST',
                  body: JSON.stringify({ jobKey: item.jobKey, reason }),
                }).catch(() => {});
                await deadLetter(item.jobKey, 'submit_validation_unresolved', reason, await capture(page, {
                  applyUrl: item.applyUrl,
                  provider,
                  stageReport,
                  validationErrors,
                  finalValidationErrors,
                  finalMissing,
                }));
                if (requiresHumanTruth(finalMissing)) {
                  await parkWaitpoint({
                    item,
                    kind: 'ANSWER_QUESTION',
                    summary: `Portalen kräver ett steg som inte kan skapas från sparad profil: ${finalMissing.map((field) => field.label).join(' · ').slice(0, 260)}`,
                    filled: allFilled,
                    missing: finalMissing,
                    provider,
                    stageReport,
                  }).catch(() => null);
                  await reportTask(item, 'BLOCKED_HUMAN', 'REQUIRED_HUMAN_INPUT_AFTER_SUBMIT', {
                    provider,
                    stageReport,
                    lastError: reason,
                  });
                  await report(item.jobKey, 'Exakt komplettering krävs', finalMissing.map((field) => field.label).join(' · ').slice(0, 240));
                } else {
                  await requestProfileFields(item.jobKey, finalMissing);
                  await reportTask(item, 'RETRY_SCHEDULED', 'SUBMIT_VALIDATION_RETRY', {
                    provider,
                    stageReport,
                    lastError: reason,
                  });
                  await report(item.jobKey, 'Validering kvar — återköar autonomt', finalValidationErrors.join(' · ').slice(0, 240));
                }
                return;
              }
              await deadLetter(item.jobKey, 'submit_unverified', 'submit clicked but no success signal detected', await capture(page, {
                applyUrl: item.applyUrl,
                provider,
                stageReport,
                validationErrors,
                finalValidationErrors,
              }));
              await api('/api/worker/unverified-submission', {
                method: 'POST',
                body: JSON.stringify({
                  jobKey: item.jobKey,
                  externalRef: page.url(),
                  reason: finalValidationErrors.length > 0
                    ? `submit validation unresolved: ${finalValidationErrors.join(' · ').slice(0, 240)}`
                    : 'submit clicked but no success signal detected',
                }),
              }).catch(() => {});
              await reportTask(item, 'SUBMIT_UNVERIFIED', 'SUBMIT_CLICKED_UNVERIFIED', {
                provider,
                stageReport,
                lastError: finalValidationErrors.length > 0
                  ? `submit validation unresolved: ${finalValidationErrors.join(' · ').slice(0, 240)}`
                  : 'submit clicked but no success signal detected',
              });
              await report(
                item.jobKey,
                'Submit klickad men inte verifierad',
                finalValidationErrors.length > 0
                  ? `Validering kvar: ${finalValidationErrors.join(' · ').slice(0, 220)}`
                  : 'Jobbet markerades inte som ansökt. Diagnostik sparad för patch/retry.',
              );
            }
            return;
          }
          const reason = 'submit button not found after authorize';
          const assistedSubmit = await stagehandAssist({
            stagehand,
            page,
            item,
            purpose: 'submit',
            provider,
            detail: reason,
          });
          if (assistedSubmit.progressed) {
            await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
            const verified = (await verifySubmitted(page, beforeUrl)) || (await softSubmitSuccess(page));
            if (verified) {
              await api('/api/worker/submitted', {
                method: 'POST',
                body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
              });
              await reportTask(item, 'SUBMITTED_VERIFIED', 'SUBMITTED_VERIFIED_STAGEHAND', {
                provider,
                stageReport,
              });
              await report(item.jobKey, 'Skickade ansökan (bekräftad via Playground-assist)', page.url());
              return;
            }
            const delegated = await stagehandAssist({
              stagehand,
              page,
              item,
              purpose: 'full_apply',
              provider,
              detail: 'delegated Browserbase agent fallback after Stagehand submit',
            });
            if (delegated.attempted) {
              await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
              await page.waitForTimeout(2500);
              const verifiedAfterDelegation = await verifySubmitted(page, beforeUrl);
              if (verifiedAfterDelegation) {
                await api('/api/worker/submitted', {
                  method: 'POST',
                  body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
                });
                await reportTask(item, 'SUBMITTED_VERIFIED', 'SUBMITTED_VERIFIED_DELEGATED_BROWSERBASE_AGENT', {
                  provider,
                  stageReport,
                });
                await report(item.jobKey, 'Skickade ansökan (bekräftad via Browserbase-agent)', page.url());
                return;
              }
            }
            // Same duplicate-apply guard: only re-run full-apply engines when the
            // submit was demonstrably rejected by visible validation errors.
            const submitRejectionErrors = await visibleValidationErrors(page);
            if (submitRejectionErrors.length > 0) {
              const localOwned = await runLocalStagehandOwnedFullApply({
                item,
                provider,
                stageReport,
                reason: `stagehand submit rejected by validation: ${submitRejectionErrors.join(' · ').slice(0, 180)}`,
              });
              if (localOwned.submitted) return;
              if (!localOwned.clickedSubmit) {
                const skyvern = await runSkyvernFallback({
                  item,
                  provider,
                  stageReport,
                  reason: localOwned.reason
                    ? `submit button/stagehand submit did not verify: ${localOwned.reason}`
                    : 'submit button/stagehand submit did not produce a success signal',
                });
                if (skyvern.submitted || skyvern.clickedSubmit) return;
              }
            }
            const finalValidationErrors = await visibleValidationErrors(page);
            await deadLetter(item.jobKey, 'stagehand_submit_unverified', 'stagehand submit action ran but no success signal detected', await capture(page, {
              applyUrl: item.applyUrl,
              provider,
              stageReport,
              finalValidationErrors,
            }));
            await api('/api/worker/unverified-submission', {
              method: 'POST',
              body: JSON.stringify({
                jobKey: item.jobKey,
                externalRef: page.url(),
                reason: finalValidationErrors.length > 0
                  ? `stagehand submit validation unresolved: ${finalValidationErrors.join(' · ').slice(0, 240)}`
                  : 'stagehand submit action ran but no success signal detected',
              }),
            }).catch(() => {});
            await reportTask(item, 'SUBMIT_UNVERIFIED', 'STAGEHAND_SUBMIT_UNVERIFIED', {
              provider,
              stageReport,
              lastError: finalValidationErrors.length > 0
                ? `stagehand submit validation unresolved: ${finalValidationErrors.join(' · ').slice(0, 240)}`
                : 'stagehand submit action ran but no success signal detected',
            });
            await report(
              item.jobKey,
              'Playground-assist klickade submit men verifiering saknas',
              finalValidationErrors.length > 0
                ? `Validering kvar: ${finalValidationErrors.join(' · ').slice(0, 220)}`
                : 'Markerar inte som ansökt förrän portalbekräftelse finns.',
            );
            return;
          }
          await api('/api/worker/submit-failed', { method: 'POST', body: JSON.stringify({ jobKey: item.jobKey, reason }) }).catch(() => {});
          await report(item.jobKey, 'Submit-knapp saknas efter godkännande', reason);
          await softEscalate({
            item,
            phase: 'SUBMIT_BUTTON_NOT_FOUND',
            reason,
            page,
            provider,
            stageReport,
          });
          return;
        }
        await report(item.jobKey, 'Submit ej auktoriserad ännu', claim.reason);
      }

      if (hasSubmit) {
        const reason = 'submit mandate missing';
        await softEscalate({
          item,
          phase: 'SUBMIT_CONFIRMATION_REQUIRED',
          reason,
          page,
          provider,
          stageReport,
        });
        await report(item.jobKey, 'Ifylld men saknar submitmandat', `${allFilled.length} fält ifyllda`);
        return;
      }

      const reason = 'form step completed but neither next nor submit was found';
      const assistedAdvance = await stagehandAssist({
        stagehand,
        page,
        item,
        purpose: 'advance',
        provider,
        detail: reason,
      });
      if (assistedAdvance.progressed) continue;
      await softEscalate({
        item,
        phase: 'NAVIGATION_STUCK',
        reason,
        page,
        provider,
        stageReport,
      });
      return;
    }

    const reason = `max form steps reached (${MAX_FORM_STEPS})`;
    await softEscalate({
      item,
      phase: 'MAX_FORM_STEPS',
      reason,
      page,
      provider,
      stageReport,
    });
    return;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'error';
    console.error(`[job ${item.jobKey}] error:`, msg);
    // Unexpected failure after trying — record to the patch queue with full context
    // (url, title, DOM snapshot, screenshot) so it can be diagnosed and patched.
    await deadLetter(item.jobKey, 'unexpected', msg, await capture(page, { applyUrl: item.applyUrl }));
    await reportFailed(item.jobKey, msg);
    await reportTask(item, 'RETRY_SCHEDULED', 'UNEXPECTED_ERROR', {
      provider: providerForUrl(item.applyUrl),
      lastError: msg,
    });
  } finally {
    if (stagehand) await stagehand.close({ force: true }).catch(() => {});
    await page.close().catch(() => {});
    if (perJob) await perJob.close().catch(() => {});
  }
}

async function tick(shared: BrowserContext | null): Promise<void> {
  try {
    await maintenanceSweepIfDue();
    await sweepGmailConfirmationsIfDue();
    await sendDigestIfDue();
    await triggerAgentIfDue();
    // Discreet mode: keep the cheap sweeps (Gmail verify, digest) running, but do
    // not open browsers / apply during quiet hours or once the daily cap is hit.
    await refreshRuntimeSettingsIfDue();
    if (inQuietHours()) { idleLog(`[discreet] Tysta timmar (${QUIET_HOURS}) — pausar ansökningar, jobb ligger kvar i kön.`); return; }
    if (dailyCapReached()) { idleLog(`[discreet] Dagligt tak (${DAILY_APPLY_CAP} ansökningar) nått — pausar till imorgon.`); return; }
    let queue: QueueItem[] = [];
    try {
      const claimed = await api<{ queue: QueueItem[] }>(`/api/worker/apply-tasks/claim?limit=${WORKER_CONCURRENCY}`, {
        headers: { 'x-worker-id': `${os.hostname()}-${process.pid}` },
      });
      queue = claimed.queue;
      if (queue.length === 0) {
        const legacy = await api<{ queue: QueueItem[] }>('/api/worker/queue');
        queue = legacy.queue;
      }
    } catch (e) {
      console.error('durable task claim failed, falling back to legacy queue:', e instanceof Error ? e.message : e);
      const legacy = await api<{ queue: QueueItem[] }>('/api/worker/queue');
      queue = legacy.queue;
    }
    if (queue.length === 0) {
      // Never look "silently dead": a throttled heartbeat says it's alive AND WHY
      // it's idle — the app can show dozens of jobs while none are servable (all
      // awaiting review/portal login/dead), which otherwise reads as "frozen".
      const n = Date.now();
      if (n - lastIdleLog > 10 * 60 * 1000) {
        lastIdleLog = n;
        let why = '';
        try {
          const d = await api<{ taskStatus?: { status: string; _count: { _all: number } }[] }>('/api/worker/apply-diagnostics');
          const t: Record<string, number> = {};
          for (const r of d.taskStatus ?? []) t[r.status] = (t[r.status] ?? 0) + (r._count?._all ?? 0);
          const parts: string[] = [];
          if (t.SUBMIT_UNVERIFIED) parts.push(`${t.SUBMIT_UNVERIFIED} inskickade väntar på verifiering/din granskning`);
          if (t.BLOCKED_HUMAN) parts.push(`${t.BLOCKED_HUMAN} väntar på din portal-inloggning`);
          if (t.QUEUED) parts.push(`${t.QUEUED} köade (cooldown/lease)`);
          if (t.FAILED) parts.push(`${t.FAILED} gav upp (stängda/döda formulär)`);
          if (parts.length) why = ` Läget: ${parts.join(' · ')}.`;
        } catch { /* diagnostics is best-effort — heartbeat must never fail */ }
        console.log(`[${stamp()}] [status] Vaken — inga applybara jobb just nu.${why} Fyll på med "Kör agenten" eller godkänn fler i appen.`);
      }
      return;
    }
    console.log(`[${stamp()}] Plockade ${queue.length} jobb. Samtidighet: ${WORKER_CONCURRENCY}.`);
    for (let i = 0; i < queue.length; i += WORKER_CONCURRENCY) {
      const batch = queue.slice(i, i + WORKER_CONCURRENCY);
      const results = await Promise.allSettled(batch.map((item) => processJob(shared, item)));
      results.forEach((result, idx) => {
        if (result.status === 'rejected') {
          console.error('processJob rejected:', batch[idx]?.jobKey, result.reason instanceof Error ? result.reason.message : result.reason);
        }
      });
    }
  } catch (err) {
    console.error('tick error:', err instanceof Error ? err.message : err);
  }
}

/**
 * One-time interactive sign-in so the agent's browser stays logged in.
 *  - Browserbase: ensures a persistent CONTEXT exists and prints a live-view URL
 *    you open to sign in (LinkedIn etc.). Cookies persist on that context id.
 *  - Local: opens a visible browser; the session saves into USER_DATA_DIR.
 */
async function runLogin(): Promise<void> {
  if (useBrowserbase) {
    const bb = new Browserbase({ apiKey: BB_API_KEY });
    let contextId = BB_CONTEXT_ID;
    if (!contextId) {
      const ctx = await bb.contexts.create(browserbaseProject());
      contextId = ctx.id;
      console.log(`\nCreated a persistent context. Set this env on the worker:\n  BROWSERBASE_CONTEXT_ID=${contextId}\n`);
    }
    const session = await bb.sessions.create({
      ...browserbaseProject(),
      keepAlive: true,
      browserSettings: { context: { id: contextId, persist: true } },
    });
    const dbg = await bb.sessions.debug(session.id);
    console.log('Open this live view and sign in to the sites you apply through (LinkedIn, etc.):');
    console.log(`  ${dbg.debuggerFullscreenUrl}\n`);
    console.log('When done, stop this process (Ctrl-C). The logins persist on the context.');
    await new Promise<void>(() => {}); // keep the session alive until Ctrl-C
    return;
  }
  console.log('Login mode — a browser will open. Sign in to the sites you apply through, then close it.');
  const { context } = await acquire(false);
  for (const url of LOGIN_URLS) {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  }
  await new Promise<void>((resolve) => context.on('close', () => resolve()));
  console.log('Login session saved.');
}

async function main() {
  // Never let a stray async error take the whole worker down — log and keep going.
  process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e instanceof Error ? e.message : e));
  process.on('uncaughtException', (e) => console.error('uncaughtException:', e instanceof Error ? e.message : e));

  if (LOGIN_MODE) {
    await runLogin();
    return;
  }
  console.log(
    `Nexus apply worker started. App: ${APP_URL}. Poll: ${POLL_INTERVAL_MS}ms. ` +
    `Browser: ${APPLY_BROWSER_MODE === 'tiered'
      ? `tiered local-first${useBrowserbase && BROWSERBASE_ESCALATION_ENABLED ? ' + Browserbase fallback' : ''}`
      : useBrowserbase
        ? 'Browserbase (cloud, per-user)'
        : REQUIRE_BROWSERBASE
          ? 'Browserbase REQUIRED but not configured'
          : `local (${USER_DATA_DIR})`}.`,
  );

  if (useBrowserbase) {
    // Cloud mode: each job opens its own session on that user's context — no shared
    // browser to hold open.
    while (true) {
      await tick(null);
      await sleep(POLL_INTERVAL_MS);
    }
  }

  // Local mode: supervise the persistent browser. Previously a failed Chromium
  // launch rejected main(), while the process-level unhandledRejection handler
  // kept Node alive with no tick loop. launchd then saw a "healthy" worker that
  // could never claim another task. Keep reacquiring until shutdown instead.
  let currentSession: Session | null = null;
  let stopping = false;
  const stop = async () => {
    stopping = true;
    await currentSession?.close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGTERM', () => { void stop(); });
  process.once('SIGINT', () => { void stop(); });

  let browserFailures = 0;
  while (!stopping) {
    try {
      currentSession = await acquire(HEADLESS);
      browserFailures = 0;
      let browserClosed = false;
      currentSession.context.once('close', () => { browserClosed = true; });
      while (!stopping && !browserClosed) {
        await tick(currentSession.context);
        await sleep(POLL_INTERVAL_MS);
      }
      if (!stopping) console.error('[browser-supervisor] Chromium stängdes oväntat; startar om.');
    } catch (error) {
      browserFailures += 1;
      console.error(
        `[browser-supervisor] Kunde inte starta Chromium (försök ${browserFailures}):`,
        error instanceof Error ? error.message : error,
      );
    } finally {
      await currentSession?.close().catch(() => {});
      currentSession = null;
    }
    if (stopping) break;
    clearStaleProfileLocks('shared');
    await sleep(Math.min(30_000, 2_000 * Math.max(1, browserFailures)));
  }
}

if (IS_MAIN) {
  main();
}
