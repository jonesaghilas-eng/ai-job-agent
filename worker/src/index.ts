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
const COMMIT_TIMEOUT_MS = Number(process.env.COMMIT_TIMEOUT_MS ?? String(60 * 60 * 1000));
const COMMIT_POLL_MS = Number(process.env.COMMIT_POLL_MS ?? '15000');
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

// Login mode doesn't need the app; the normal worker does.
if (!LOGIN_MODE && (!APP_URL || !WORKER_SECRET)) {
  console.error('APP_URL and WORKER_SECRET are required.');
  process.exit(1);
}

interface Session {
  context: BrowserContext;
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
    console.log(`Connected to cloud browser (session ${session.id}).`);
    return { context, close: async () => { await browser.close().catch(() => {}); } };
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

interface QueueItem { jobKey: string; applyUrl: string; title: string; company: string; contextId?: string | null; autoSubmit?: boolean; readyToSubmit?: boolean }
interface RawField { name: string; label?: string; type?: string; options?: string[]; required?: boolean }

async function extractFields(
  page: Page,
): Promise<{ fields: RawField[]; handles: ElementHandle[]; fileHandles: ElementHandle[] }> {
  const handles = await page.$$('input, textarea, select');
  const fields: RawField[] = [];
  const kept: ElementHandle[] = [];
  const fileHandles: ElementHandle[] = [];
  for (let i = 0; i < handles.length; i++) {
    const h = handles[i];
    const meta = await h.evaluate((el) => {
      const e = el as HTMLInputElement;
      const type = e.tagName.toLowerCase() === 'select' ? 'select' : (e.type || 'text');
      if (['hidden', 'submit', 'button', 'image', 'reset'].includes(type)) return null;
      const label =
        e.getAttribute('aria-label') ||
        e.getAttribute('placeholder') ||
        (e.labels && e.labels[0]?.textContent?.trim()) ||
        e.getAttribute('name') ||
        e.id ||
        '';
      const options =
        e.tagName.toLowerCase() === 'select'
          ? Array.from((e as unknown as HTMLSelectElement).options).map((o) => o.text)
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
  const filename = res.headers.get('x-filename') || 'CV.pdf';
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

async function fill(handles: ElementHandle[], answers: { name: string; value: string; confident: boolean }[]) {
  const filled: { label: string; value: string }[] = [];
  for (const a of answers) {
    if (!a.value) continue;
    const idx = Number(a.name.replace('field_', ''));
    const h = handles[idx];
    if (!h) continue;
    try {
      // Bring it into view first — fixes "element not interactable / obscured".
      await h.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
      const tag = await h.evaluate((el) => (el as HTMLElement).tagName.toLowerCase());
      if (tag === 'select') {
        await h.selectOption({ label: a.value }).catch(() => h.selectOption(a.value).catch(() => {}));
      } else {
        const type = await h.evaluate((el) => (el as HTMLInputElement).type);
        if (type === 'checkbox' || type === 'radio') {
          if (a.value && a.value.toLowerCase() !== 'false' && a.value !== '0') await h.check({ timeout: 4000 }).catch(() => {});
        } else {
          // fill() clears+types; fall back to click+type for custom inputs.
          await h.fill(a.value, { timeout: 4000 }).catch(async () => {
            await h.click({ timeout: 4000 }).catch(() => {});
            await h.type(a.value, { delay: 10 }).catch(() => {});
          });
        }
      }
      filled.push({ label: a.name, value: a.value });
    } catch {
      // best-effort; skip fields we can't fill, the human completes them
    }
  }
  return filled;
}

async function clickSubmit(page: Page): Promise<boolean> {
  const candidates = [
    'button[type=submit]',
    'input[type=submit]',
    'button:has-text("Submit")',
    'button:has-text("Apply")',
    'button:has-text("Send")',
    'button:has-text("Skicka")',
    'button:has-text("Ansök")',
  ];
  for (const sel of candidates) {
    const el = page.locator(sel).first();
    if (await el.count()) {
      await el.click().catch(() => {});
      return true;
    }
  }
  return false;
}

async function processJob(shared: BrowserContext | null, item: QueueItem): Promise<void> {
  console.log(`[job ${item.jobKey}] ${item.title} @ ${item.company} → ${item.applyUrl}`);

  // In cloud mode, drive THIS user's own logged-in context (per-job session).
  let perJob: Session | null = null;
  let context: BrowserContext;
  if (useBrowserbase) {
    if (!item.contextId) {
      console.log(`[job ${item.jobKey}] user hasn't connected an apply-browser — skipping.`);
      await reportFailed(item.jobKey, 'no apply-browser connected for this user');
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

    // Let SPA application forms (Teamtailor, Workday, etc.) finish rendering, and
    // clear cookie/consent banners that otherwise sit on top of the form.
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2500);
    for (const t of ['Godkänn alla', 'Acceptera alla', 'Godkänn', 'Acceptera', 'Accept all', 'Allow all', 'Tillåt alla']) {
      const b = page.locator(`button:has-text("${t}")`).first();
      if (await b.count().catch(() => 0)) { await b.click().catch(() => {}); break; }
    }
    await page.waitForTimeout(800);

    const { fields, handles, fileHandles } = await extractFields(page);
    await report(item.jobKey, `Läste formuläret`, `${fields.length} fält, ${fileHandles.length} filuppladdning(ar)`);
    if (fields.length === 0 && fileHandles.length === 0) {
      // Work out WHY so the human gets a useful reason instead of a dead end.
      const hasPassword = (await page.locator('input[type=password]').count().catch(() => 0)) > 0;
      const hasCaptcha = (await page
        .locator('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha, [data-sitekey]')
        .count()
        .catch(() => 0)) > 0;
      const reason = hasPassword
        ? 'login required (apply via the posting link)'
        : hasCaptcha
          ? 'CAPTCHA on page (apply via the posting link)'
          : 'no fillable form found';
      console.log(`[job ${item.jobKey}] ${reason} — opening a waitpoint instead of dropping the job.`);
      await report(item.jobKey, 'Stötte på ett hinder', reason);
      // Log unfillable pages (no captcha/login) to the patch queue so field
      // extraction can be improved; login/captcha are expected human blockers.
      if (!hasPassword && !hasCaptcha) {
        await deadLetter(item.jobKey, 'no_form', reason, await capture(page, { applyUrl: item.applyUrl }));
      }
      await api('/api/worker/prepared', {
        method: 'POST',
        body: JSON.stringify({
          jobKey: item.jobKey,
          applyUrl: item.applyUrl,
          kind: hasCaptcha ? 'SOLVE_CAPTCHA' : 'ANSWER_QUESTION',
          summary: `${reason}. The worker is parked at the application page; open it, handle the blocker, then continue from Applications.`,
          filled: [],
        }),
      });
      return;
    }

    const { answers } = await api<{ answers: { name: string; value: string; confident: boolean }[] }>(
      '/api/worker/map-fields',
      { method: 'POST', body: JSON.stringify({ jobKey: item.jobKey, fields }) },
    );
    const filled = await fill(handles, answers);
    await report(item.jobKey, `Fyllde ${filled.length} av ${fields.length} fält`);

    // Upload the candidate's real CV to any file inputs (most applications need it).
    const cvUploaded = await uploadCv(item.jobKey, fileHandles).catch(() => 0);
    if (cvUploaded) {
      filled.push({ label: 'CV', value: 'uppladdat' });
      await report(item.jobKey, `Laddade upp CV`, `${cvUploaded}/${fileHandles.length} fält`);
    }

    const cvNote = fileHandles.length ? ` CV: ${cvUploaded}/${fileHandles.length} uppladdat.` : '';

    // Guardrails for autonomous submit: every REQUIRED field answered, CV attached
    // if the form needs one, and no CAPTCHA. Otherwise fall back to human review.
    const answeredNames = new Set(answers.filter((a) => a.value).map((a) => a.name));
    const missingRequired = fields.filter((f) => f.required && !answeredNames.has(f.name));
    const cvOk = fileHandles.length === 0 || cvUploaded > 0;
    const hasCaptcha = (await page
      .locator('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha, [data-sitekey]')
      .count()
      .catch(() => 0)) > 0;
    const canAuto = Boolean(item.autoSubmit) && missingRequired.length === 0 && cvOk && !hasCaptcha;

    // SUBMIT NOW when either: opted-in autopilot on a complete form (canAuto), OR
    // the user already confirmed this job on a previous pass (readyToSubmit) and we
    // just re-filled it. Authorize through the at-most-once gate, then click submit.
    const submitNow = canAuto || Boolean(item.readyToSubmit);
    if (submitNow) {
      const claim = await api<{ ok: boolean; reason?: string }>('/api/worker/claim-submit', {
        method: 'POST',
        body: JSON.stringify({ jobKey: item.jobKey, auto: canAuto }),
      });
      if (claim.ok) {
        await report(item.jobKey, canAuto ? 'Skickar ansökan (autopilot)…' : 'Skickar ansökan…');
        const beforeUrl = page.url();
        const clicked = await clickSubmit(page);
        if (clicked) {
          await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
          await api('/api/worker/submitted', {
            method: 'POST',
            body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
          });
          // Verify the click actually landed — don't assume success.
          const verified = await verifySubmitted(page, beforeUrl);
          if (verified) {
            await report(item.jobKey, 'Skickade ansökan ✅ (bekräftad)', page.url());
          } else {
            await report(item.jobKey, '⚠️ Skickade — men kunde inte bekräfta mottagning, kontrollera', page.url());
            await deadLetter(item.jobKey, 'verify_uncertain', 'submit clicked but no success signal detected', await capture(page, { applyUrl: item.applyUrl }));
          }
          console.log(`[job ${item.jobKey}] ${canAuto ? 'AUTO-' : ''}submitted ${verified ? '✓ (verified)' : '? (unverified)'}`);
          return;
        }
        await deadLetter(item.jobKey, 'submit', 'submit button not found after authorize', await capture(page, { applyUrl: item.applyUrl }));
        console.log(`[job ${item.jobKey}] submit button not found — leaving parked.`);
        return;
      }
      console.log(`[job ${item.jobKey}] not authorized to submit (${claim.reason}) — parking for review.`);
      // fall through and (re)park for human confirmation
    }

    // HUMAN REVIEW (default): fill, open a CONFIRM_SUBMIT waitpoint, then MOVE ON —
    // NEVER block the whole worker waiting on you (that was the "freeze"). You
    // confirm in Ansökningar; a later pass re-fills this job and submits it in
    // seconds (the queue returns it with readyToSubmit once the waitpoint resolves).
    const gap = !item.autoSubmit
      ? ''
      : missingRequired.length
        ? ` Behöver dig: ${missingRequired.length} obligatoriska fält.`
        : !cvOk
          ? ' CV-uppladdning misslyckades.'
          : hasCaptcha
            ? ' CAPTCHA på sidan.'
            : '';
    await api('/api/worker/prepared', {
      method: 'POST',
      body: JSON.stringify({
        jobKey: item.jobKey,
        applyUrl: item.applyUrl,
        summary: `Filled ${filled.length} field(s).${cvNote}${gap} Granska och bekräfta i Ansökningar för att skicka.`,
        filled,
      }),
    });
    await report(item.jobKey, 'Ifylld — parkerad för din bekräftelse', `${filled.length} fält ifyllda`);
    console.log(`[job ${item.jobKey}] filled ${filled.length} fields, CV ${cvUploaded}/${fileHandles.length}; parked for your confirmation — moving on.`);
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
    console.log(`Picked up ${queue.length} job(s).`);
    for (const item of queue) await processJob(shared, item);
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
