import http from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright';
import {
  attemptAccountAutomation,
  classifyPage,
  clickSubmit,
  verifySubmitted,
  type QueueItem,
} from './index';
import { logger } from './modules/logger.js';
const log = logger('auth-smoke');

const PORT = Number(process.env.AUTH_SMOKE_PORT ?? '4178');
const BASE = `http://127.0.0.1:${PORT}`;

function page(title: string, body: string) {
  return `<!doctype html>
  <html lang="sv">
    <head><meta charset="utf-8"><title>${title}</title></head>
    <body>${body}</body>
  </html>`;
}

function redirect(res: http.ServerResponse, location: string) {
  res.writeHead(303, { location });
  res.end();
}

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', BASE);
    if (req.method === 'POST' && url.pathname === '/signup') return redirect(res, '/apply?account=created');
    if (req.method === 'POST' && url.pathname === '/email-start') return redirect(res, '/email-signup-step2');
    if (req.method === 'POST' && url.pathname === '/email-signup-step2') return redirect(res, '/apply?account=created-multistep');
    if (req.method === 'POST' && url.pathname === '/login') return redirect(res, '/apply?account=logged-in');
    if (req.method === 'POST' && url.pathname === '/apply') return redirect(res, '/thanks');

    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (url.pathname === '/signup') {
      res.end(page('Skapa konto', `
        <h1>Skapa kandidatkonto</h1>
        <form method="post" action="/signup">
          <div class="field"><label for="n1">Fullständigt namn</label><input id="n1" name="full_name" autocomplete="name" required></div>
          <div class="field"><label for="e1">E-postadress</label><input id="e1" name="email" type="email" autocomplete="email" required></div>
          <div class="field"><label for="p1">Lösenord</label><input id="p1" name="password" type="password" autocomplete="new-password" required></div>
          <div class="field"><label for="p2">Bekräfta lösenord</label><input id="p2" name="password_confirmation" type="password" autocomplete="new-password" required></div>
          <label><input type="checkbox" required> Jag godkänner villkoren</label>
          <button type="submit">Skapa konto</button>
        </form>
      `));
      return;
    }
    if (url.pathname === '/login') {
      res.end(page('Logga in', `
        <h1>Logga in kandidat</h1>
        <form method="post" action="/login">
          <div class="field"><span>Din e-post</span><input id="login-mail" required></div>
          <div class="field"><span>Ditt lösenord</span><input id="login-pass" type="password" required></div>
          <button type="submit">Logga in</button>
        </form>
      `));
      return;
    }
    if (url.pathname === '/email-start') {
      res.end(page('Skapa konto med e-post', `
        <h1>Skapa konto</h1>
        <form method="post" action="/email-start">
          <label>E-post <input name="candidate_email" autocomplete="email" required></label>
          <button type="submit">Fortsätt med e-post</button>
        </form>
      `));
      return;
    }
    if (url.pathname === '/email-signup-step2') {
      res.end(page('Slutför konto', `
        <h1>Slutför kandidatkonto</h1>
        <form method="post" action="/email-signup-step2">
          <label>Fullständigt namn <input name="name" autocomplete="name" required></label>
          <label>Mobilnummer <input name="mobile" autocomplete="tel" required></label>
          <label>Lösenord <input name="new_password" type="password" autocomplete="new-password" required></label>
          <label>Bekräfta lösenord <input name="new_password_confirm" type="password" autocomplete="new-password" required></label>
          <label><input type="checkbox" required> Jag godkänner villkoren</label>
          <button type="submit">Skapa konto</button>
        </form>
      `));
      return;
    }
    if (url.pathname === '/login-with-create') {
      res.end(page('Kandidatkonto', `
        <h1>Kandidatkonto krävs</h1>
        <form method="post" action="/login">
          <input aria-label="E-post" required>
          <input aria-label="Lösenord" type="password" required>
          <button type="submit">Logga in</button>
        </form>
        <a href="/signup">Skapa konto</a>
      `));
      return;
    }
    if (url.pathname === '/apply') {
      res.end(page('Ansökan', `
        <h1>Ansökan</h1>
        <form method="post" action="/apply">
          <label>Motivation <textarea required></textarea></label>
          <label>Telefon <input name="phone" required></label>
          <button type="submit">Skicka ansökan</button>
        </form>
      `));
      return;
    }
    if (url.pathname === '/thanks') {
      res.end(page('Tack', '<h1>Tack för din ansökan</h1><p>Vi har tagit emot din ansökan.</p>'));
      return;
    }
    redirect(res, '/signup');
  });
  server.listen(PORT);
  return server;
}

function queueItem(applyUrl: string): QueueItem {
  return {
    jobKey: 'auth-smoke-job',
    applyUrl,
    title: 'Auth Smoke Role',
    company: 'Local Fixture AB',
    autoSubmit: true,
    readyToSubmit: true,
    applyAccount: {
      name: 'Zina Dabbab',
      email: 'zina.dabbab@example.test',
      phone: '0701234567',
      password: 'Nexus-Smoke-Password-26!',
      autoCreate: true,
    },
  };
}

async function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

async function run() {
  const server = startServer();
  await once(server, 'listening');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ locale: 'sv-SE', timezoneId: 'Europe/Stockholm' });
  const page = await context.newPage();
  try {
    await page.goto(`${BASE}/signup`, { waitUntil: 'domcontentloaded' });
    const signupClass = await classifyPage(page);
    await assert(signupClass.pageKind === 'login', `expected signup to classify as auth/login, got ${signupClass.pageKind}`);
    const signup = await attemptAccountAutomation(page, queueItem(`${BASE}/signup`));
    await assert(signup.status === 'continued', `signup did not continue: ${signup.reason}`);
    await assert(page.url().includes('/apply'), `signup did not reach apply page: ${page.url()}`);

    await page.goto(`${BASE}/email-start`, { waitUntil: 'domcontentloaded' });
    const multistep = await attemptAccountAutomation(page, queueItem(`${BASE}/email-start`));
    await assert(multistep.status === 'continued', `multistep signup did not continue: ${multistep.reason}`);
    await assert(page.url().includes('/apply'), `multistep signup did not reach apply page: ${page.url()}`);

    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
    const login = await attemptAccountAutomation(page, queueItem(`${BASE}/login`));
    await assert(login.status === 'continued', `login did not continue: ${login.reason}`);
    await assert(page.url().includes('/apply'), `login did not reach apply page: ${page.url()}`);

    await page.locator('textarea').fill('Jag är intresserad av rollen och kan bidra direkt.');
    await page.locator('input[name=phone]').fill('0701234567');
    const beforeSubmit = page.url();
    const submit = await clickSubmit(page);
    await assert(submit.clicked, `submit was not clicked: ${submit.strategy}`);
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
    await assert(await verifySubmitted(page, beforeSubmit), 'submit was not verified on thank-you page');

    log.info('auth-smoke ok: signup, multistep signup, login, apply submit, and verification passed');
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    server.close();
  }
}

run().catch((error) => {
  log.error('auth-smoke failed:', { error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
