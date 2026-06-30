/**
 * Nexus apply worker (Railway).
 *
 * Browser mechanics ONLY — it never holds provider keys or the CV. For each
 * queued job it: opens the application page, reads the form, asks the app to map
 * fields → answers, fills them, opens a CONFIRM_SUBMIT waitpoint, and waits for
 * the human to confirm. It clicks submit ONLY after the app authorizes it
 * (claim-submit, which requires the resolved waitpoint). This is the compliant
 * "autopilot to the gate": the agent does everything up to the last tap.
 *
 * v1 form-filling is best-effort and heuristic — but the safety is absolute:
 * nothing is submitted without a human commit, so an imperfect fill just means
 * the human edits before confirming.
 */
import { chromium, type Browser, type BrowserContext, type ElementHandle, type Page } from 'playwright';
import Browserbase from '@browserbasehq/sdk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP_URL = (process.env.APP_URL ?? '').replace(/\/$/, '');
const WORKER_SECRET = process.env.WORKER_SECRET ?? '';
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? '60000');
const HEADLESS = process.env.HEADLESS !== 'false';
const USER_AGENT =
  process.env.USER_AGENT ??
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
// Local fallback profile (used only when Browserbase isn't configured).
const USER_DATA_DIR = process.env.USER_DATA_DIR ?? './nexus-profile';

// Managed cloud browser (Browserbase): gives the agent its OWN persistent,
// anti-bot, logged-in browser. With a CONTEXT id the session reuses saved logins.
const BB_API_KEY = process.env.BROWSERBASE_API_KEY ?? '';
const BB_PROJECT_ID = process.env.BROWSERBASE_PROJECT_ID ?? '';
const BB_CONTEXT_ID = process.env.BROWSERBASE_CONTEXT_ID ?? '';
const useBrowserbase = Boolean(BB_API_KEY && BB_PROJECT_ID);

// `npm start -- --login` (or LOGIN_MODE=true): sign in ONCE so the session persists.
// With Browserbase it prints a live-view URL; locally it opens a visible browser.
const LOGIN_MODE = process.argv.includes('--login') || process.env.LOGIN_MODE === 'true';
const LOGIN_URLS = (process.env.LOGIN_URLS ?? 'https://www.linkedin.com/login')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const MAX_RETRIES = Number(process.env.MAX_RETRIES ?? '2'); // fail-safe retries for transient errors
const MAX_FORM_STEPS = Number(process.env.MAX_FORM_STEPS ?? '6'); // multi-page forms: Teamtailor, Workday, etc.
const HUMAN_HANDOFF_TIMEOUT_MS = Number(process.env.HUMAN_HANDOFF_TIMEOUT_MS ?? String(10 * 60 * 1000));
const HUMAN_HANDOFF_POLL_MS = Number(process.env.HUMAN_HANDOFF_POLL_MS ?? '5000');
const WORKER_CONCURRENCY = Math.max(1, Number(process.env.WORKER_CONCURRENCY ?? (useBrowserbase ? '2' : '1')));

// Login mode doesn't need the app; the normal worker does.
if (!LOGIN_MODE && (!APP_URL || !WORKER_SECRET)) {
  console.error('APP_URL and WORKER_SECRET are required.');
  process.exit(1);
}

interface Session {
  context: BrowserContext;
  sessionId?: string;
  liveViewUrl?: string;
  close: () => Promise<void>;
}

/**
 * Acquire a browser context. Prefer the managed cloud browser (persistent login +
 * anti-bot) when configured; otherwise fall back to a local persistent profile.
 */
async function acquire(headless: boolean, contextId?: string): Promise<Session> {
  if (useBrowserbase) {
    const ctxId = contextId || BB_CONTEXT_ID;
    const bb = new Browserbase({ apiKey: BB_API_KEY });
    const session = await bb.sessions.create({
      projectId: BB_PROJECT_ID,
      keepAlive: true,
      ...(ctxId ? { browserSettings: { context: { id: ctxId, persist: true } } } : {}),
    });
    const browser: Browser = await chromium.connectOverCDP(session.connectUrl);
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const debug = await bb.sessions.debug(session.id).catch(() => null);
    const liveViewUrl = debug?.debuggerFullscreenUrl;
    console.log(`Connected to cloud browser (session ${session.id}).`);
    return { context, sessionId: session.id, liveViewUrl, close: async () => { await browser.close().catch(() => {}); } };
  }
  const context = await chromium.launchPersistentContext(USER_DATA_DIR, {
    headless,
    userAgent: USER_AGENT,
    viewport: { width: 1280, height: 900 },
  });
  return { context, close: async () => { await context.close().catch(() => {}); } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

/** Stream one human-readable step to the live visualizer. Best-effort telemetry. */
async function report(jobKey: string, step: string, detail?: string): Promise<void> {
  console.log(`[job ${jobKey}] ${step}${detail ? ` — ${detail}` : ''}`);
  try {
    await api('/api/worker/event', { method: 'POST', body: JSON.stringify({ jobKey, step, detail }) });
  } catch {
    // telemetry must never break the worker
  }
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
async function verifySubmitted(page: Page, beforeUrl: string): Promise<boolean> {
  const url = page.url();
  if (url !== beforeUrl && /thank|tack|success|complete|received|confirm|submitted|sent|klar/i.test(url)) return true;
  let text = '';
  try { text = await page.locator('body').innerText({ timeout: 3000 }); } catch { /* ignore */ }
  return /(tack för din ansökan|ansökan (har )?(skickats|mottagits|registrerats|tagits emot)|vi har (tagit emot|mottagit)|thank you for (your )?appl|application (was )?(received|submitted|sent|complete)|your application has been)/i.test(text);
}

interface BrowserHealth { provider: string; status: 'unknown' | 'logged_in' | 'logged_out' | 'blocked'; loginUrl: string; lastCheckedAt?: string | null; detail?: string | null }
interface ApplyAccount { name?: string | null; email?: string | null; password?: string | null; autoCreate?: boolean }
interface QueueItem { jobKey: string; applyUrl: string; title: string; company: string; contextId?: string | null; autoSubmit?: boolean; readyToSubmit?: boolean; browserHealth?: BrowserHealth[]; applyAccount?: ApplyAccount }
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

function providerForUrl(url: string): string {
  const u = url.toLowerCase();
  if (/teamtailor/.test(u)) return 'Teamtailor';
  if (/linkedin/.test(u)) return 'LinkedIn';
  if (/arbetsformedlingen|platsbanken|jobtech/.test(u)) return 'Platsbanken';
  if (/workday|myworkdayjobs/.test(u)) return 'Workday';
  if (/greenhouse/.test(u)) return 'Greenhouse';
  return 'Generic';
}

function healthForApplyUrl(item: QueueItem): BrowserHealth | null {
  const provider = providerForUrl(item.applyUrl);
  return item.browserHealth?.find((h) => h.provider === provider) ?? null;
}

async function extractFields(
  page: Page,
): Promise<{ fields: RawField[]; handles: ElementHandle[]; fileHandles: ElementHandle[] }> {
  const handles = await page.$$('input, textarea, select, [contenteditable="true"]');
  const fields: RawField[] = [];
  const kept: ElementHandle[] = [];
  const fileHandles: ElementHandle[] = [];
  for (let i = 0; i < handles.length; i++) {
    const h = handles[i];
    const meta = await h.evaluate((el) => {
      const e = el as HTMLInputElement;
      const tag = e.tagName.toLowerCase();
      const type = tag === 'select' ? 'select' : tag === 'textarea' ? 'textarea' : e.getAttribute('contenteditable') === 'true' ? 'textarea' : (e.type || 'text');
      if (['hidden', 'submit', 'button', 'image', 'reset'].includes(type)) return null;
      const text = (node: Element | null) => node?.textContent?.replace(/\s+/g, ' ').trim() || '';
      const labelledBy = (e.getAttribute('aria-labelledby') || '')
        .split(/\s+/)
        .map((id) => text(document.getElementById(id)))
        .filter(Boolean)
        .join(' ');
      const idLabel = e.id ? text(document.querySelector(`label[for="${CSS.escape(e.id)}"]`)) : '';
      const parentText = text(e.closest('label') || e.closest('[data-testid], .field, .form-group, .form-field, div'));
      const label =
        labelledBy ||
        e.getAttribute('aria-label') ||
        e.getAttribute('placeholder') ||
        e.getAttribute('autocomplete') ||
        (e.labels && e.labels[0]?.textContent?.trim()) ||
        idLabel ||
        parentText.slice(0, 180) ||
        e.getAttribute('name') ||
        e.id ||
        '';
      const options =
        tag === 'select'
          ? Array.from((e as unknown as HTMLSelectElement).options).map((o) => o.text || o.value).filter(Boolean)
          : undefined;
      const required = e.required || e.getAttribute('aria-required') === 'true' || /\*/.test(label);
      return { type, label, options, required };
    });
    if (!meta) continue;
    if (meta.type === 'file') { fileHandles.push(h); continue; } // CV upload, handled separately
    fields.push({ name: `field_${kept.length}`, label: meta.label, type: meta.type, options: meta.options, required: meta.required });
    kept.push(h);
  }
  return { fields, handles: kept, fileHandles };
}

async function classifyPage(page: Page): Promise<PageClassification> {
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
  const hasPassword = (await page.locator('input[type=password]').count().catch(() => 0)) > 0;
  const fillableCount = (await page.locator('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]').count().catch(() => 0));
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
  for (const t of ['Godkänn alla', 'Acceptera alla', 'Godkänn', 'Acceptera', 'Accept all', 'Allow all', 'Tillåt alla']) {
    const b = page.locator(`button:has-text("${t}")`).first();
    if (await b.count().catch(() => 0)) {
      await b.click({ timeout: 4000 }).catch(() => {});
      break;
    }
  }
}

function includesAny(value: string, needles: string[]): boolean {
  const v = value.toLowerCase().replace(/\s+/g, ' ').trim();
  return needles.some((needle) => v.includes(needle));
}

async function findAction(page: Page, labels: string[]): Promise<ElementHandle | null> {
  const candidates = await page.$$('button, a, input[type=submit], input[type=button], input[type=image], [role=button]');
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
      const rect = e.getBoundingClientRect();
      const disabled = input.disabled || e.getAttribute('aria-disabled') === 'true';
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      return { label, disabled, visible };
    }).catch(() => null);
    if (!meta || meta.disabled || !meta.visible) continue;
    if (includesAny(meta.label, labels)) return h;
  }
  return null;
}

async function hasAction(page: Page, labels: string[]): Promise<boolean> {
  const h = await findAction(page, labels);
  return Boolean(h);
}

async function hasSubmitCandidate(page: Page): Promise<boolean> {
  if (await hasAction(page, SUBMIT_ACTIONS)) return true;
  const count = await page
    .locator('form button[type=submit], form input[type=submit], button[type=submit], input[type=submit]')
    .count()
    .catch(() => 0);
  return count > 0;
}

/** Download the user's CV from the app and upload it to every file input. */
async function uploadCv(jobKey: string, fileHandles: ElementHandle[]): Promise<number> {
  if (fileHandles.length === 0) return 0;
  const res = await fetch(`${APP_URL}/api/worker/cv?jobKey=${encodeURIComponent(jobKey)}`, {
    headers: { Authorization: `Bearer ${WORKER_SECRET}` },
  });
  if (!res.ok) {
    console.log(`[job ${jobKey}] no CV available to upload (${res.status}).`);
    return 0;
  }
  const filename = (res.headers.get('x-filename') || 'CV.pdf').replace(/[^\w.-]+/g, '_');
  const buf = Buffer.from(await res.arrayBuffer());
  const tmp = path.join(os.tmpdir(), `nexus-cv-${Date.now()}-${filename}`);
  fs.writeFileSync(tmp, buf);
  let uploaded = 0;
  for (const h of fileHandles) {
    try {
      await h.setInputFiles(tmp);
      uploaded++;
    } catch {
      // some file inputs are hidden behind custom widgets; the human attaches it
    }
  }
  fs.unlinkSync(tmp);
  return uploaded;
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
      if (tag === 'select') {
        let selected = false;
        await h.selectOption({ label: a.value }).then(() => { selected = true; }).catch(() => {});
        if (!selected) await h.selectOption(a.value).then(() => { selected = true; }).catch(() => {});
        if (!selected) throw new Error('select_failed');
      } else {
        const type = await h.evaluate((el) => (el as HTMLInputElement).type);
        if (type === 'checkbox' || type === 'radio') {
          if (a.value && a.value.toLowerCase() !== 'false' && a.value !== '0') await h.check({ timeout: 4000 }).catch(() => {});
        } else {
          // fill() clears+types; fall back to click+type for custom inputs.
          await h.fill(a.value, { timeout: 4000 }).catch(async () => {
            await h.click({ timeout: 4000 }).catch(() => {});
            await h.type(a.value, { delay: 10 }).catch(async () => {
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
const INITIAL_APPLY_ACTIONS = ['apply now', 'apply', 'ansök nu', 'ansök här', 'ansök', 'start application', 'börja ansökan', 'skicka ansökan'];
const LOGIN_ACTIONS = ['log in', 'login', 'sign in', 'continue', 'fortsätt', 'nästa', 'logga in', 'signa in'];
const CREATE_ACCOUNT_ACTIONS = ['create account', 'sign up', 'register', 'registrera', 'skapa konto', 'create profile', 'new account', 'continue'];
const CREATE_ACCOUNT_LINKS = ['create account', 'sign up', 'register', 'registrera', 'skapa konto', 'new account', 'don’t have an account', "don't have an account"];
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

async function fillVisible(page: Page, selectors: string[], value: string, options?: { all?: boolean }): Promise<number> {
  if (!value) return 0;
  let filled = 0;
  for (const selector of selectors) {
    const loc = page.locator(selector);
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
        await field.type(value, { delay: 10 }).catch(async () => {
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

async function checkRequiredAccountBoxes(page: Page): Promise<number> {
  const boxes = await page.$$('input[type=checkbox]');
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
  const fullName = (name || fallback).trim();
  const parts = fullName.split(/\s+/).filter(Boolean);
  return { fullName, firstName: parts[0] ?? '', lastName: parts.slice(1).join(' ') };
}

async function submitAuthForm(page: Page, item: QueueItem, mode: 'login' | 'create'): Promise<{ ok: boolean; detail: string }> {
  const account = item.applyAccount;
  const email = account?.email?.trim() ?? '';
  const password = account?.password?.trim() ?? '';
  if (!email || !password) return { ok: false, detail: 'apply_account_credentials_missing' };

  const beforeUrl = page.url();
  const { fullName, firstName, lastName } = splitName(account?.name, email);
  const emailFilled = await fillVisible(page, [
    'input[type=email]',
    'input[autocomplete=email]',
    'input[name*="email" i]',
    'input[id*="email" i]',
    'input[placeholder*="email" i]',
    'input[placeholder*="e-post" i]',
    'input[name*="mail" i]',
    'input[id*="mail" i]',
  ], email);
  const passwordFilled = await fillVisible(page, ['input[type=password]'], password, { all: mode === 'create' });

  if (mode === 'create') {
    await fillVisible(page, ['input[autocomplete=name]', 'input[name*="full" i][name*="name" i]', 'input[id*="full" i][id*="name" i]', 'input[placeholder*="name" i]', 'input[placeholder*="namn" i]'], fullName);
    await fillVisible(page, ['input[autocomplete=given-name]', 'input[name*="first" i]', 'input[id*="first" i]', 'input[placeholder*="förnamn" i]'], firstName);
    await fillVisible(page, ['input[autocomplete=family-name]', 'input[name*="last" i]', 'input[id*="last" i]', 'input[placeholder*="efternamn" i]'], lastName);
    await checkRequiredAccountBoxes(page);
  }

  if (emailFilled === 0 && passwordFilled === 0) return { ok: false, detail: 'auth_fields_not_found' };
  const clicked = await clickAction(page, mode === 'create' ? CREATE_ACCOUNT_ACTIONS : LOGIN_ACTIONS);
  if (!clicked) {
    const submit = await page.locator('form button[type=submit], form input[type=submit], button[type=submit], input[type=submit]').first();
    if ((await submit.count().catch(() => 0)) > 0) {
      await submit.click({ timeout: 8000 }).catch(async () => {
        await submit.evaluate((el) => (el as HTMLElement).click()).catch(() => {});
      });
    } else {
      return { ok: false, detail: 'auth_submit_not_found' };
    }
  }
  await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(1500);

  const text = `${page.url()} ${await bodyText(page)}`;
  if (/verify|verification|confirm.*email|bekräfta.*e-?post|kod|code|two.?factor|2fa|bankid|magic link/i.test(text)) {
    return { ok: false, detail: 'email_or_2fa_verification_required' };
  }
  const stillPassword = (await page.locator('input[type=password]').count().catch(() => 0)) > 0;
  const authError = /invalid|incorrect|wrong password|fel lösenord|kunde inte logga in|no account|not found|already exists|redan registrerad/i.test(text);
  if (!stillPassword && (page.url() !== beforeUrl || !authError)) return { ok: true, detail: `${mode}_submitted` };
  return { ok: false, detail: authError ? 'auth_rejected' : 'auth_did_not_progress' };
}

async function attemptAccountAutomation(page: Page, item: QueueItem): Promise<{ status: 'continued' | 'needs_human' | 'failed'; reason: string }> {
  const account = item.applyAccount;
  if (!account?.email || !account.password) return { status: 'needs_human', reason: 'apply_account_credentials_missing' };

  const text = `${page.url()} ${await bodyText(page)}`.toLowerCase();
  if (/captcha|robot|verify you are human|bankid|two.?factor|2fa|verification code|magic link|bekräftelsekod/.test(text)) {
    return { status: 'needs_human', reason: 'human_verification_required' };
  }

  const looksCreate = /create account|sign up|register|skapa konto|registrera|new account|candidate account/.test(text);
  if (looksCreate && account.autoCreate) {
    const created = await submitAuthForm(page, item, 'create');
    return created.ok ? { status: 'continued', reason: created.detail } : { status: 'needs_human', reason: created.detail };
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
      return created.ok ? { status: 'continued', reason: created.detail } : { status: 'needs_human', reason: created.detail };
    }
  }

  return { status: 'needs_human', reason: loggedIn.detail };
}

async function clickSubmit(page: Page): Promise<{ clicked: boolean; strategy: string }> {
  if (await clickAction(page, SUBMIT_ACTIONS)) return { clicked: true, strategy: 'label' };

  const submit = page.locator('form button[type=submit], form input[type=submit], button[type=submit], input[type=submit]').first();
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

  const requested = await page.evaluate(() => {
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

async function processJob(shared: BrowserContext | null, item: QueueItem): Promise<void> {
  console.log(`[job ${item.jobKey}] ${item.title} @ ${item.company} → ${item.applyUrl}`);

  // In cloud mode, drive THIS user's own logged-in context (per-job session).
  let perJob: Session | null = null;
  let context: BrowserContext;
  if (useBrowserbase) {
    if (!item.contextId) {
      console.log(`[job ${item.jobKey}] user hasn't connected an apply-browser — skipping.`);
      await report(item.jobKey, 'Apply-browser saknas', 'Koppla inloggad webbläsare i profilen innan workern kan ansöka externt.');
      await parkWaitpoint({
        item,
        kind: 'ANSWER_QUESTION',
        summary: 'Koppla en inloggad apply-browser i profilen. Workern behöver din persistenta Browserbase-session för externa ansökningsformulär.',
        filled: [],
        missing: [{ label: 'Apply browser', reason: 'browserbase_context_missing', required: true }],
        provider: providerForUrl(item.applyUrl),
        stageReport: [],
      });
      return;
    }
    perJob = await acquire(true, item.contextId);
    context = perJob.context;
  } else if (shared) {
    context = shared;
  } else {
    await reportFailed(item.jobKey, 'no browser available');
    return;
  }

  const page = await context.newPage();
  try {
    const providerHealth = healthForApplyUrl(item);
    if (providerHealth) {
      await report(item.jobKey, 'Kontrollerar inloggad browser', `${providerHealth.provider}: ${providerHealth.status}`);
      if (providerHealth.status === 'logged_in') {
        await report(item.jobKey, `${providerHealth.provider} inloggad`, 'Fortsätter med samma browser-session.');
      }
      if (providerHealth.status === 'logged_out' && item.applyAccount?.email && item.applyAccount?.password) {
        await report(item.jobKey, `${providerHealth.provider} ej inloggad`, 'Workern fortsätter till ansökan och försöker login/skapa konto automatiskt.');
      }
      if (providerHealth.status === 'blocked' || (providerHealth.status === 'logged_out' && (!item.applyAccount?.email || !item.applyAccount?.password))) {
        const reason = providerHealth.status === 'blocked'
          ? `${providerHealth.provider} kräver mänsklig kontroll innan workern fortsätter`
          : `${providerHealth.provider} kräver inloggning och apply-konto saknar mejl/lösenord`;
        if (providerHealth.loginUrl) {
          await page.goto(providerHealth.loginUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
        }
        const waitpointId = await parkWaitpoint({
          item,
          kind: 'ANSWER_QUESTION',
          summary: `${reason}. Lägg in apply-konto i profilen eller öppna live browser, logga in/lös kontrollen, och tryck Done, fortsätt.`,
          filled: [],
          missing: [{ label: providerHealth.provider, reason, required: true }],
          provider: providerHealth.provider,
          stageReport: [],
          liveViewUrl: perJob?.liveViewUrl,
          browserSessionId: perJob?.sessionId,
        });
        await report(item.jobKey, `Login behövs på ${providerHealth.provider}`, perJob?.liveViewUrl ? 'Live browser är redo.' : providerHealth.detail ?? undefined);
        if (!waitpointId || !perJob?.liveViewUrl) return;
        const status = await waitForWaitpointResolution(item.jobKey, waitpointId);
        if (status === 'RESOLVED') {
          await report(item.jobKey, 'Fortsätter i samma session', `${providerHealth.provider} handoff klar.`);
        } else {
          await report(item.jobKey, 'Login-waitpoint väntar fortfarande', 'Jobbet ligger kvar parkerat.');
          return;
        }
      }
    }

    await report(item.jobKey, `Öppnade webbläsaren (${useBrowserbase ? 'Browserbase' : 'Chromium'})`, item.applyUrl);
    // Fail-safe: retry transient page loads with backoff before giving up.
    let loaded = false;
    for (let attempt = 0; attempt <= MAX_RETRIES && !loaded; attempt++) {
      try {
        await page.goto(item.applyUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        loaded = true;
      } catch (e) {
        if (attempt === MAX_RETRIES) {
          const msg = e instanceof Error ? e.message : 'error';
          console.log(`[job ${item.jobKey}] page load failed after ${MAX_RETRIES + 1} tries — skipping.`);
          await deadLetter(item.jobKey, 'page_load', `page load failed after ${MAX_RETRIES + 1} tries: ${msg}`, { applyUrl: item.applyUrl });
          await reportFailed(item.jobKey, `page load: ${msg}`);
          return;
        }
        await report(item.jobKey, `Sidan svarade inte — försöker igen (${attempt + 1}/${MAX_RETRIES})`);
        await sleep(2000 * (attempt + 1));
      }
    }
    await report(item.jobKey, 'Öppnade ansökningssidan');

    // Multi-step external applications: keep moving through "apply/next" pages,
    // fill each step, and only park when the worker reaches either a human
    // blocker or the final submit gate.
    const allFilled: FilledField[] = [];
    const allMissing: MissingField[] = [];
    const stageReport: StageReport[] = [];
    let provider = 'Generic';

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
        await report(item.jobKey, 'Ansökan verkar redan vara mottagen', page.url());
        return;
      }

      if (classification.blockers.includes('captcha') || classification.blockers.includes('login')) {
        const captcha = classification.blockers.includes('captcha');
        let authReason = '';
        if (!captcha) {
          await report(item.jobKey, 'Försöker login/konto automatiskt', `${provider} · ${item.applyAccount?.autoCreate ? 'konto-skapande tillåtet' : 'login först'}`);
          const auth = await attemptAccountAutomation(page, item);
          if (auth.status === 'continued') {
            await report(item.jobKey, 'Login/konto klart — fortsätter', auth.reason);
            continue;
          }
          authReason = auth.reason;
          await report(item.jobKey, 'Login/konto kräver mänskligt steg', auth.reason);
        }
        const reason = captcha
          ? 'CAPTCHA eller bot-kontroll kräver mänskligt steg'
          : `Inloggning, konto eller e-postverifiering krävs i ansökningsflödet (${authReason || 'auth_needs_human'})`;
        const hasLiveView = Boolean(perJob?.liveViewUrl);
        await report(
          item.jobKey,
          captcha ? 'Pausad för CAPTCHA' : 'Pausad för inloggning',
          hasLiveView ? 'Öppna live browser och tryck Done när det är löst.' : reason,
        );
        const waitpointId = await parkWaitpoint({
          item,
          kind: captcha ? 'SOLVE_CAPTCHA' : 'ANSWER_QUESTION',
          summary: `${reason}. Öppna live browser, lös steget i samma inloggade session och tryck Done, fortsätt. Workern väntar upp till ${Math.round(HUMAN_HANDOFF_TIMEOUT_MS / 60000)} minuter och fortsätter automatiskt om du hinner.`,
          filled: allFilled,
          missing: [{ label: captcha ? 'CAPTCHA' : 'Login/konto', reason: captcha ? reason : (authReason || 'auth_automation_needs_human'), required: true }],
          provider,
          stageReport,
          liveViewUrl: perJob?.liveViewUrl,
          browserSessionId: perJob?.sessionId,
        });

        if (!waitpointId || !hasLiveView) return;

        const status = await waitForWaitpointResolution(item.jobKey, waitpointId);
        if (status === 'RESOLVED') {
          await report(item.jobKey, captcha ? 'CAPTCHA löst — fortsätter' : 'Inloggning klar — fortsätter');
          continue;
        }
        if (status === 'EXPIRED') {
          await report(item.jobKey, 'Mänskligt steg löpte ut', 'Jobbet ligger kvar som waitpoint.');
          return;
        }
        await report(item.jobKey, 'Mänskligt steg väntar fortfarande', 'Sessionen stängs; jobbet kan fortsätta från kön när waitpointen är löst.');
        return;
      }

      const { fields, handles, fileHandles } = await extractFields(page);
      await report(item.jobKey, `Läste steg ${step}`, `${fields.length} fält, ${fileHandles.length} filuppladdning(ar)`);

      if (fields.length === 0 && fileHandles.length === 0) {
        const clicked = await clickAction(page, INITIAL_APPLY_ACTIONS);
        if (clicked) {
          await report(item.jobKey, 'Hittade ansökningsknapp — går vidare');
          await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          continue;
        }

        const reason = classification.pageKind === 'external_listing'
          ? 'hittade jobbannons men ingen fungerande ansökningsknapp'
          : 'no fillable form found';
        await deadLetter(item.jobKey, 'no_form', reason, await capture(page, { applyUrl: item.applyUrl, classification }));
        await report(item.jobKey, 'Stötte på ett hinder', reason);
        await parkWaitpoint({
          item,
          kind: 'ANSWER_QUESTION',
          summary: `${reason}. Workern är parkerad på sidan och har sparat diagnostik så flödet kan förbättras.`,
          filled: allFilled,
          missing: [{ label: 'Application form', reason, required: true }],
          provider,
          stageReport,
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
        const missing = fields
          .filter((field) => field.required)
          .map((field) => ({
            label: field.label || field.name,
            name: field.name,
            reason: 'ai_mapping_failed',
            required: true,
          }));
        await report(item.jobKey, 'Parkerad för formulärkomplettering', reason);
        await parkWaitpoint({
          item,
          kind: 'ANSWER_QUESTION',
          summary: `AI:n kunde inte mappa formuläret på steg ${step}, så jobbet parkerades i stället för att markeras som misslyckat. Fyll i saknade fält i live browser och tryck Done för att fortsätta.`,
          filled: allFilled,
          missing: missing.length > 0 ? missing : [{ label: 'Formulärfält', reason: 'ai_mapping_failed', required: true }],
          provider,
          stageReport,
        });
        return;
      }
      const fillResult = await fill(handles, fields, answers);
      allFilled.push(...fillResult.filled.map((f) => ({ ...f, label: `Steg ${step}: ${f.label}` })));
      allMissing.push(...fillResult.missing);
      await report(item.jobKey, `Fyllde ${fillResult.filled.length} av ${fields.length} fält`, fillResult.missing.length ? `${fillResult.missing.length} saknas` : undefined);

      const cvUploaded = await uploadCv(item.jobKey, fileHandles).catch(() => 0);
      if (cvUploaded) {
        allFilled.push({ label: `Steg ${step}: CV`, value: 'uppladdat' });
        await report(item.jobKey, 'Laddade upp CV', `${cvUploaded}/${fileHandles.length} fält`);
      }
      if (fileHandles.length > 0 && cvUploaded === 0) {
        allMissing.push({ label: 'CV', reason: 'cv_upload_failed_or_missing', required: true });
      }

      const stepMissing = fillResult.missing.length + (fileHandles.length > 0 && cvUploaded === 0 ? 1 : 0);
      stageReport.push({
        step,
        url: page.url(),
        provider,
        pageKind: classification.pageKind,
        fields: fields.length,
        uploads: fileHandles.length,
        missing: stepMissing,
      });

      if (stepMissing > 0) {
        await report(item.jobKey, 'Behöver komplettering', `${stepMissing} obligatoriska saker saknas`);
        await parkWaitpoint({
          item,
          kind: 'ANSWER_QUESTION',
          summary: `Workern fyllde det den kunde på steg ${step}, men ${stepMissing} obligatoriska saker saknas. Komplettera detta, sedan kan jobbet fortsätta.`,
          filled: allFilled,
          missing: allMissing,
          provider,
          stageReport,
        });
        return;
      }

      const hasNext = await hasAction(page, NEXT_ACTIONS);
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
        const claim = await api<{ ok: boolean; reason?: string }>('/api/worker/claim-submit', {
          method: 'POST',
          body: JSON.stringify({ jobKey: item.jobKey, auto: canAuto }),
        });
        if (claim.ok) {
          await report(item.jobKey, canAuto ? 'Skickar ansökan (autopilot)' : 'Skickar ansökan');
          const beforeUrl = page.url();
          const submit = await clickSubmit(page);
          if (submit.clicked) {
            await report(item.jobKey, 'Submit klickad', submit.strategy);
            await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
            const verified = await verifySubmitted(page, beforeUrl);
            if (verified) {
              await api('/api/worker/submitted', {
                method: 'POST',
                body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
              });
              await report(item.jobKey, 'Skickade ansökan (bekräftad)', page.url());
            } else {
              await api('/api/worker/unverified-submission', {
                method: 'POST',
                body: JSON.stringify({
                  jobKey: item.jobKey,
                  externalRef: page.url(),
                  reason: 'submit clicked but no success signal detected',
                }),
              }).catch(() => {});
              await report(item.jobKey, 'Submit klickad men inte verifierad', 'Jobbet markerades inte som ansökt. Väntar på riktig portalbekräftelse eller manuell kontroll.');
            }
            return;
          }
          const reason = 'submit button not found after authorize';
          await api('/api/worker/submit-failed', { method: 'POST', body: JSON.stringify({ jobKey: item.jobKey, reason }) }).catch(() => {});
          await report(item.jobKey, 'Submit-knapp saknas efter godkännande', 'Jobbet parkerades för manuell slutgranskning i stället för att låsas.');
          await parkWaitpoint({
            item,
            kind: 'ANSWER_QUESTION',
            summary: 'Workern kunde inte hitta eller aktivera slutknappen efter ditt godkännande. Granska sista steget, klicka submit manuellt om knappen syns, eller tryck Done för att låta workern försöka igen.',
            filled: allFilled,
            missing: [{ label: 'Submit', reason, required: true }],
            provider,
            stageReport,
            liveViewUrl: perJob?.liveViewUrl,
            browserSessionId: perJob?.sessionId,
          });
          return;
        }
        await report(item.jobKey, 'Submit ej auktoriserad ännu', claim.reason);
      }

      if (hasSubmit) {
        await parkWaitpoint({
          item,
          kind: 'CONFIRM_SUBMIT',
          summary: `Workern har fyllt ansökan genom ${stageReport.length} steg hos ${provider}, men saknar submit-mandat. Tryck Ansök från jobbet igen om detta inte var avsiktligt.`,
          filled: allFilled,
          missing: allMissing,
          provider,
          stageReport,
        });
        await report(item.jobKey, 'Ifylld — parkerad för din bekräftelse', `${allFilled.length} fält ifyllda`);
        return;
      }

      const reason = 'form step completed but neither next nor submit was found';
      await deadLetter(item.jobKey, 'navigation_stuck', reason, await capture(page, { applyUrl: item.applyUrl, stageReport }));
      await parkWaitpoint({
        item,
        kind: 'ANSWER_QUESTION',
        summary: `${reason}. Workern är parkerad så du kan granska sidan; diagnostik har sparats.`,
        filled: allFilled,
        missing: [{ label: 'Navigation', reason, required: true }],
        provider,
        stageReport,
      });
      return;
    }

    const reason = `max form steps reached (${MAX_FORM_STEPS})`;
    await deadLetter(item.jobKey, 'max_form_steps', reason, await capture(page, { applyUrl: item.applyUrl, stageReport }));
    await parkWaitpoint({
      item,
      kind: 'ANSWER_QUESTION',
      summary: `${reason}. Workern har fyllt det den kunde men stoppar för granskning så den inte klickar runt okontrollerat.`,
      filled: allFilled,
      missing: [{ label: 'Form flow', reason, required: true }],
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
  } finally {
    await page.close().catch(() => {});
    if (perJob) await perJob.close().catch(() => {});
  }
}

async function tick(shared: BrowserContext | null): Promise<void> {
  try {
    const { queue } = await api<{ queue: QueueItem[] }>('/api/worker/queue');
    if (queue.length === 0) return;
    console.log(`Picked up ${queue.length} job(s). Concurrency: ${WORKER_CONCURRENCY}.`);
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
      const ctx = await bb.contexts.create({ projectId: BB_PROJECT_ID });
      contextId = ctx.id;
      console.log(`\nCreated a persistent context. Set this env on the worker:\n  BROWSERBASE_CONTEXT_ID=${contextId}\n`);
    }
    const session = await bb.sessions.create({
      projectId: BB_PROJECT_ID,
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
    `Browser: ${useBrowserbase ? 'Browserbase (cloud, per-user)' : `local (${USER_DATA_DIR})`}.`,
  );

  if (useBrowserbase) {
    // Cloud mode: each job opens its own session on that user's context — no shared
    // browser to hold open.
    while (true) {
      await tick(null);
      await sleep(POLL_INTERVAL_MS);
    }
  }

  // Local mode: one persistent profile reused across jobs.
  const session = await acquire(HEADLESS);
  process.on('SIGTERM', () => session.close().then(() => process.exit(0)));
  process.on('SIGINT', () => session.close().then(() => process.exit(0)));
  while (true) {
    await tick(session.context);
    await sleep(POLL_INTERVAL_MS);
  }
}

main();
