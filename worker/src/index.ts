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
import { chromium, type BrowserContext, type ElementHandle, type Page } from 'playwright';

const APP_URL = (process.env.APP_URL ?? '').replace(/\/$/, '');
const WORKER_SECRET = process.env.WORKER_SECRET ?? '';
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? '60000');
const COMMIT_TIMEOUT_MS = Number(process.env.COMMIT_TIMEOUT_MS ?? String(60 * 60 * 1000));
const COMMIT_POLL_MS = Number(process.env.COMMIT_POLL_MS ?? '15000');
const HEADLESS = process.env.HEADLESS !== 'false';
// A PERSISTENT browser profile so logins (LinkedIn, Indeed, company portals) stick
// across runs and the agent presents as a real, signed-in human — not a fresh bot.
const USER_DATA_DIR = process.env.USER_DATA_DIR ?? './nexus-profile';
const USER_AGENT =
  process.env.USER_AGENT ??
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
// `npm start -- --login` (or LOGIN_MODE=true): open a visible browser so you can
// sign in once; the session is saved into USER_DATA_DIR and reused headless after.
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

function newContext(headless: boolean): Promise<BrowserContext> {
  return chromium.launchPersistentContext(USER_DATA_DIR, {
    headless,
    userAgent: USER_AGENT,
    viewport: { width: 1280, height: 900 },
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${APP_URL}${path}`, {
    ...init,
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

interface QueueItem { jobKey: string; applyUrl: string; title: string; company: string }
interface RawField { name: string; label?: string; type?: string; options?: string[] }

async function extractFields(page: Page): Promise<{ fields: RawField[]; handles: ElementHandle[] }> {
  const handles = await page.$$('input, textarea, select');
  const fields: RawField[] = [];
  const kept: ElementHandle[] = [];
  for (let i = 0; i < handles.length; i++) {
    const h = handles[i];
    const meta = await h.evaluate((el) => {
      const e = el as HTMLInputElement;
      const type = e.tagName.toLowerCase() === 'select' ? 'select' : (e.type || 'text');
      if (['hidden', 'submit', 'button', 'file', 'image', 'reset'].includes(type)) return null;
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
      return { type, label, options };
    });
    if (!meta) continue;
    fields.push({ name: `field_${kept.length}`, label: meta.label, type: meta.type, options: meta.options });
    kept.push(h);
  }
  return { fields, handles: kept };
}

async function fill(handles: ElementHandle[], answers: { name: string; value: string; confident: boolean }[]) {
  const filled: { label: string; value: string }[] = [];
  for (const a of answers) {
    if (!a.value) continue;
    const idx = Number(a.name.replace('field_', ''));
    const h = handles[idx];
    if (!h) continue;
    try {
      const tag = await h.evaluate((el) => el.tagName.toLowerCase());
      if (tag === 'select') {
        await h.selectOption({ label: a.value }).catch(() => h.selectOption(a.value));
      } else {
        const type = await h.evaluate((el) => (el as HTMLInputElement).type);
        if (type === 'checkbox' || type === 'radio') {
          if (a.value && a.value.toLowerCase() !== 'false' && a.value !== '0') await h.check().catch(() => {});
        } else {
          await h.fill(a.value);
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

async function processJob(context: BrowserContext, item: QueueItem): Promise<void> {
  console.log(`[job ${item.jobKey}] ${item.title} @ ${item.company} → ${item.applyUrl}`);
  const page = await context.newPage();
  try {
    // Fail-safe: retry transient page loads with backoff before giving up.
    let loaded = false;
    for (let attempt = 0; attempt <= MAX_RETRIES && !loaded; attempt++) {
      try {
        await page.goto(item.applyUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        loaded = true;
      } catch (e) {
        if (attempt === MAX_RETRIES) {
          console.log(`[job ${item.jobKey}] page load failed after ${MAX_RETRIES + 1} tries — skipping.`);
          await reportFailed(item.jobKey, `page load: ${e instanceof Error ? e.message : 'error'}`);
          return;
        }
        await sleep(2000 * (attempt + 1));
      }
    }

    const { fields, handles } = await extractFields(page);
    if (fields.length === 0) {
      console.log(`[job ${item.jobKey}] no form fields found — leaving for manual apply.`);
      await reportFailed(item.jobKey, 'no form fields');
      return;
    }

    const { answers } = await api<{ answers: { name: string; value: string; confident: boolean }[] }>(
      '/api/worker/map-fields',
      { method: 'POST', body: JSON.stringify({ jobKey: item.jobKey, fields }) },
    );
    const filled = await fill(handles, answers);

    await api('/api/worker/prepared', {
      method: 'POST',
      body: JSON.stringify({
        jobKey: item.jobKey,
        applyUrl: item.applyUrl,
        summary: `Filled ${filled.length}/${fields.length} fields. Review and confirm to submit.`,
        filled,
      }),
    });
    console.log(`[job ${item.jobKey}] filled ${filled.length}/${fields.length}; waiting for human commit…`);

    // Wait for the human to resolve the CONFIRM_SUBMIT waitpoint.
    const deadline = Date.now() + COMMIT_TIMEOUT_MS;
    let committed = false;
    while (Date.now() < deadline) {
      const r = await api<{ committed: boolean }>(`/api/worker/commit?jobKey=${item.jobKey}`);
      if (r.committed) { committed = true; break; }
      await sleep(COMMIT_POLL_MS);
    }
    if (!committed) {
      console.log(`[job ${item.jobKey}] no commit within timeout — leaving the filled form parked.`);
      return;
    }

    // Authorize (writes IN_FLIGHT marker BEFORE we click) — at-most-once gate.
    const claim = await api<{ ok: boolean; reason?: string }>('/api/worker/claim-submit', {
      method: 'POST',
      body: JSON.stringify({ jobKey: item.jobKey }),
    });
    if (!claim.ok) {
      console.log(`[job ${item.jobKey}] not authorized to submit (${claim.reason}) — skipping.`);
      return;
    }

    const clicked = await clickSubmit(page);
    if (!clicked) {
      console.log(`[job ${item.jobKey}] submit button not found after commit — needs manual submit.`);
      return;
    }
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    await api('/api/worker/submitted', {
      method: 'POST',
      body: JSON.stringify({ jobKey: item.jobKey, externalRef: page.url() }),
    });
    console.log(`[job ${item.jobKey}] submitted ✓`);
  } catch (err) {
    console.error(`[job ${item.jobKey}] error:`, err instanceof Error ? err.message : err);
    await reportFailed(item.jobKey, err instanceof Error ? err.message : 'error');
  } finally {
    await page.close().catch(() => {});
  }
}

async function tick(context: BrowserContext): Promise<void> {
  try {
    const { queue } = await api<{ queue: QueueItem[] }>('/api/worker/queue');
    if (queue.length === 0) return;
    console.log(`Picked up ${queue.length} job(s).`);
    for (const item of queue) await processJob(context, item);
  } catch (err) {
    console.error('tick error:', err instanceof Error ? err.message : err);
  }
}

/** One-time interactive sign-in: opens a visible browser; you log in to the sites
 *  you'll apply through. The session is saved into USER_DATA_DIR and reused. */
async function runLogin(): Promise<void> {
  console.log('Login mode — a browser will open. Sign in to the sites you apply through, then close it.');
  const context = await newContext(false);
  for (const url of LOGIN_URLS) {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  }
  // Keep the browser open until the operator closes the last window.
  await new Promise<void>((resolve) => context.on('close', () => resolve()));
  console.log('Login session saved.');
}

async function main() {
  if (LOGIN_MODE) {
    await runLogin();
    return;
  }
  console.log(`Nexus apply worker started. App: ${APP_URL}. Poll: ${POLL_INTERVAL_MS}ms. Profile: ${USER_DATA_DIR}.`);
  const context = await newContext(HEADLESS);
  process.on('SIGTERM', () => context.close().then(() => process.exit(0)));
  process.on('SIGINT', () => context.close().then(() => process.exit(0)));
  while (true) {
    await tick(context);
    await sleep(POLL_INTERVAL_MS);
  }
}

main();
