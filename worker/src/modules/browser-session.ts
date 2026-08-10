/**
 * Browser acquisition and management for the apply worker.
 *
 * Handles the local persistent Chromium profile and shared browser utilities.
 * Stagehand is the production browser owner; this module is its deterministic
 * Playwright fallback and the explicit login-mode launcher.
 */

import { chromium, type ElementHandle, type Frame, type Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import type { QueueItem, Session, BrowserRuntime } from './types.js';

// ── Environment constants ──────────────────────────────────────────────────

export const HEADLESS = process.env.HEADLESS !== 'false';

export const USER_AGENT =
  process.env.USER_AGENT ??
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** Per-tenant persistent fallback profile. */
export const USER_DATA_DIR = process.env.USER_DATA_DIR ?? './nexus-profile';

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
 * Acquire the isolated local Playwright fallback. Production apply tasks first
 * call acquireStagehandOwnedSession and therefore normally never launch here.
 */
export async function acquire(
  headless: boolean,
  _contextId: string | undefined,
  _runtime: BrowserRuntime,
  profileKey = 'shared',
): Promise<Session> {
  const profileDir = path.join(USER_DATA_DIR, safeProfileKey(profileKey));
  const context = await chromium.launchPersistentContext(profileDir, {
    headless,
    // Playwright otherwise appends --no-sandbox to its Chromium defaults.
    // Explicitly enable Chromium's process sandbox for every Nexus browser.
    chromiumSandbox: true,
    userAgent: USER_AGENT,
    viewport: { width: 1280, height: 900 },
    locale: 'sv-SE',
    timezoneId: 'Europe/Stockholm',
    acceptDownloads: false,
    serviceWorkers: 'block',
    args: [
      '--disable-dev-shm-usage',
      // Use the OS resolver that BrowserActionBroker validates and pins. Chrome's
      // independent async resolver could otherwise observe a different rebinding
      // answer between broker authorization and socket connection.
      '--disable-features=AsyncDns',
      // Watchable window: when visible (headful), open at a fixed, out-of-the-way
      // spot so the user can drag it to its own macOS Space and glance at it.
      ...(headless ? [] : ['--window-position=60,90', '--window-size=1320,1000']),
    ],
  });
  await context.addInitScript(NAME_SHIM_SCRIPT);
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

// Compatibility surfaces used by older tests/adapters. Runtime selection is no
// longer dynamic: one Stagehand-owned local browser is the product architecture.
export function chooseBrowserRuntime(_item: QueueItem): BrowserRuntime {
  void _item;
  return 'local';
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

export function browserExecutableReady(): boolean {
  try {
    const executablePath = process.env.CHROME_PATH || chromium.executablePath();
    return Boolean(executablePath && fs.existsSync(executablePath));
  } catch {
    return false;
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
