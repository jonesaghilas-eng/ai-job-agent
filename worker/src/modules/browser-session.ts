/**
 * Browser acquisition and management for the apply worker.
 *
 * Handles local Chromium and Browserbase cloud browser sessions, profile
 * management, human-typing simulation, and browser runtime selection logic.
 */

import { chromium, type Browser, type BrowserContext, type ElementHandle, type Frame, type Page } from 'playwright';
import Browserbase from '@browserbasehq/sdk';
import fs from 'node:fs';
import path from 'node:path';
import type { QueueItem, Session, BrowserRuntime } from './types.js';
import { saveWorkerState, registerHydration } from './worker-state.js';
import { logger } from './logger.js';

const log = logger('browser-session');

// ── Environment constants ──────────────────────────────────────────────────

export const HEADLESS = process.env.HEADLESS !== 'false';

export const USER_AGENT =
  process.env.USER_AGENT ??
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** Local fallback profile (used only when Browserbase isn't configured). */
export const USER_DATA_DIR = process.env.USER_DATA_DIR ?? './nexus-profile';

// Managed cloud browser (Browserbase). The worker keeps this code path for an
// explicit future opt-in, but local Stagehand is the default because Browserbase
// quota must never stop the apply queue.
export const BB_API_KEY = process.env.BROWSERBASE_API_KEY ?? '';
export const BB_PROJECT_ID = process.env.BROWSERBASE_PROJECT_ID ?? '';
export const BB_CONTEXT_ID = process.env.BROWSERBASE_CONTEXT_ID ?? '';
export const BROWSERBASE_WORKER_ENABLED = process.env.BROWSERBASE_WORKER_ENABLED === 'true';
export const useBrowserbase = BROWSERBASE_WORKER_ENABLED && Boolean(BB_API_KEY);
export const REQUIRE_BROWSERBASE = process.env.REQUIRE_BROWSERBASE === 'true';
export const APPLY_BROWSER_MODE = (process.env.APPLY_BROWSER_MODE ?? 'local').toLowerCase();
export const BROWSERBASE_ESCALATION_ENABLED = process.env.BROWSERBASE_ESCALATION_ENABLED === 'true';
export const BROWSERBASE_CAPTCHA_WAIT_MS = Number(process.env.BROWSERBASE_CAPTCHA_WAIT_MS ?? '45000');

export const browserbaseProject = () => (BB_PROJECT_ID ? { projectId: BB_PROJECT_ID } : {});

// Local Stagehand CDP flags (needed by acquire for ignoreDefaultArgs/args)
const STAGEHAND_ENABLED = process.env.STAGEHAND_ENABLED !== 'false';
const STAGEHAND_LOCAL = process.env.STAGEHAND_LOCAL !== 'false';
const STAGEHAND_LOCAL_CDP = process.env.STAGEHAND_LOCAL_CDP === 'true';
const stagehandLocalReady = STAGEHAND_ENABLED && STAGEHAND_LOCAL && STAGEHAND_LOCAL_CDP;
const STAGEHAND_CDP_PORT = Number(process.env.STAGEHAND_CDP_PORT ?? '9222');

// ── Profile helpers ────────────────────────────────────────────────────────

export function safeProfileKey(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, '_').slice(0, 120) || 'default';
}

export function localProfileKey(item: QueueItem): string {
  return item.userId || item.applyAccount?.email || 'unknown-user';
}

// ── Name shim ──────────────────────────────────────────────────────────────

/**
 * tsx/esbuild transpiles this file with keepNames: every inner `const helper = () =>`
 * in a page.evaluate closure gets wrapped in a __name(...) call that only exists in
 * the Node module scope. Playwright serializes the closure with fn.toString(), so in
 * the page __name is undefined and the evaluate throws ReferenceError — silently, when
 * the call site has .catch(). Defining the shim in every document makes all serialized
 * closures work as written. (String script so the shim itself can't be transformed.)
 */
export const NAME_SHIM_SCRIPT = String.raw`globalThis.__name = globalThis.__name || ((fn, name) => { try { Object.defineProperty(fn, 'name', { value: name, configurable: true }); } catch (e) {} return fn; });`;

/**
 * For pages we did not create (Stagehand's own browser): inject the shim into the
 * CURRENT document right before running serialized-closure evaluates on it.
 */
export async function ensurePageNameShim(page: { evaluate(fn: string): Promise<unknown> }): Promise<void> {
  await page.evaluate(NAME_SHIM_SCRIPT).catch(() => {});
}

// ── Browser acquisition ────────────────────────────────────────────────────

/**
 * Acquire a browser context. Prefer the managed cloud browser (persistent login +
 * anti-bot) when configured; otherwise fall back to a local persistent profile.
 */
export async function acquire(
  headless: boolean,
  contextId?: string,
  runtime: BrowserRuntime = 'local',
  profileKey = 'shared',
): Promise<Session> {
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
    log.info(`Connected to cloud browser (session ${session.id}).`);
    return {
      context,
      sessionId: session.id,
      liveViewUrl,
      connectUrl: session.connectUrl,
      close: async () => { await browser.close().catch(() => {}); },
    };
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

// ── Human typing ───────────────────────────────────────────────────────────

/** Type a value at a randomized human pace, so instant robotic fills don't flag. */
export async function humanType(handle: ElementHandle, value: string): Promise<void> {
  await handle.click({ timeout: 4000 }).catch(() => {});
  for (const ch of value) {
    await handle.type(ch, { delay: 35 + Math.random() * 85 }).catch(() => {});
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Browserbase circuit breaker ────────────────────────────────────────────

/**
 * Circuit breaker: once Browserbase reports quota exhaustion (or repeated session
 * failures) stop CHOOSING it for a while, instead of burning every retry attempt on
 * a dead escalation path (that's how tasks maxed out to FAILED). Local is the
 * fallback — never a dead end.
 */
export let browserbaseUnavailableUntil = 0;

registerHydration('browserbase:cooldown', (value) => {
  if (typeof value === 'number') browserbaseUnavailableUntil = value;
});

export function browserbaseAvailable(): boolean {
  return useBrowserbase && Date.now() >= browserbaseUnavailableUntil;
}

export async function browserbaseAcquirePhase(error: unknown): Promise<{ phase: string; title: string; message: string }> {
  const message = error instanceof Error ? error.message : String(error);
  if (/402|free plan|minutes limit|quota|payment|required|upgrade/i.test(message)) {
    browserbaseUnavailableUntil = Date.now() + 6 * 60 * 60 * 1000; // quota: back off 6h
    log.info('Browserbase quota exhausted — running local-only for 6h.');
  } else {
    browserbaseUnavailableUntil = Math.max(browserbaseUnavailableUntil, Date.now() + 10 * 60 * 1000); // transient: 10m
  }
  await saveWorkerState('browserbase:cooldown', browserbaseUnavailableUntil).catch(() => {});
  return {
    phase: /402|free plan|minutes limit|quota|payment|required|upgrade/i.test(message)
      ? 'BROWSERBASE_QUOTA_EXHAUSTED'
      : 'BROWSERBASE_SESSION_FAILED',
    title: /402|free plan|minutes limit|quota|payment|required|upgrade/i.test(message)
      ? 'Browserbase-kvot slut'
      : 'Kunde inte öppna Browserbase',
    message,
  };
}

// ── Browser runtime selection ──────────────────────────────────────────────

import { providerForUrl } from './url-utils.js';

export function chooseBrowserRuntime(item: QueueItem): BrowserRuntime {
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

export function shouldEscalateWithBrowserbase(item: QueueItem, phase: string): boolean {
  if (!useBrowserbase) return false;
  if (!BROWSERBASE_ESCALATION_ENABLED) return false;
  if (!browserbaseAvailable() || !item.contextId) return false;
  if ((item.phase ?? '').startsWith('ESCALATE_BROWSERBASE')) return false;
  if (phase.startsWith('ESCALATE_BROWSERBASE')) return false;
  if (/CAPTCHA|LOGIN_HANDOFF|MISSING_TRUTHFUL|JOB_CLOSED|BROWSERBASE|EMAIL_|SUBMIT_CONFIRMATION_REQUIRED/.test(phase)) return false;
  return true;
}

export function ensureStagehandChromePath(): void {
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

// ── Page roots utility ─────────────────────────────────────────────────────

/**
 * Return the page plus all child frames (excluding the main frame duplicate).
 * Used extensively across form extraction and filling to cover iframe-hosted forms.
 */
export function pageRoots(page: Page): (Page | Frame)[] {
  return [page, ...page.frames().filter((frame) => frame !== page.mainFrame())];
}
