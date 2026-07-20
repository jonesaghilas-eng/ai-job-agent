import http from 'node:http';
import { once } from 'node:events';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import {
  attemptAccountAutomation,
  classifyPage,
  clickSubmit,
  verifySubmitted,
  type QueueItem,
} from './index';
import type { AutonomyPolicy } from './modules/autonomy-policy.js';
import type {
  BrowserActionBroker,
  ProposedBrowserAction,
} from './modules/browser-action-broker.js';
import { logger } from './modules/logger.js';
const log = logger('auth-smoke');

const REQUESTED_PORT = Number(process.env.AUTH_SMOKE_PORT ?? '0');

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
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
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
  server.listen(REQUESTED_PORT, '127.0.0.1');
  return server;
}

function policy(): AutonomyPolicy {
  return {
    version: 'nexus-autonomy-v1',
    enabled: true,
    paused: false,
    maxDailySubmits: 3,
    maxConcurrentBrowsers: 1,
    minScoreThreshold: 85,
    budgets: { dayUsd: 0.03, missionUsd: 0.01, visionUsd: 0.005 },
    models: { text: 'deepseek/deepseek-v4-flash', vision: 'qwen/qwen3-vl-8b-instruct' },
    engineOrder: ['playwright', 'stagehand', 'skyvern'],
    sourceAllowList: [],
    sourceBlockList: [],
    consents: {
      submit: 'nexus-autonomy-v1',
      email_send: '',
      portal_account_create: '',
      cv_upload: '',
      terms_accept: '',
    },
  };
}

function queueItem(applyUrl: string): QueueItem {
  return {
    jobKey: 'auth-smoke-job',
    userId: 'auth-smoke-user',
    applyUrl,
    title: 'Auth Smoke Role',
    company: 'Local Fixture AB',
    applyTaskId: 'auth-smoke-task',
    attemptCount: 1,
    workerId: 'auth-smoke-worker',
    cancelEpoch: 0,
    browserFenceToken: 'auth-smoke-fence-token',
    browserLeaseId: 'auth-smoke-lease',
    browserLeaseGeneration: 1,
    autoSubmit: true,
    readyToSubmit: true,
    applyAccount: {
      name: 'Zina Dabbab',
      email: 'zina.dabbab@example.test',
      phone: '0701234567',
      password: 'Nexus-Smoke-Password-26!',
      autoCreate: true,
    },
    autonomyPolicy: policy(),
  };
}

async function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

function smokeBroker(): BrowserActionBroker {
  return {
    async authorize(action: ProposedBrowserAction) {
      if (action.kind === 'FILL') {
        return action.valueRef?.startsWith('CredentialRef:') ? 'HOST_HANDLED' : 'ALLOW';
      }
      if (action.kind === 'CLICK' && action.purpose === 'PORTAL_LOGIN') return 'HOST_HANDLED';
      return 'DENY';
    },
  } as BrowserActionBroker;
}

async function run() {
  const server = startServer();
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('auth smoke fixture did not bind a TCP port');
    const base = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({ locale: 'sv-SE', timezoneId: 'Europe/Stockholm' });
    const page = await context.newPage();
    const broker = smokeBroker();

    await page.goto(`${base}/signup`, { waitUntil: 'domcontentloaded' });
    const signupClass = await classifyPage(page);
    await assert(signupClass.pageKind === 'login', `expected signup to classify as auth/login, got ${signupClass.pageKind}`);
    const signup = await attemptAccountAutomation(page, queueItem(`${base}/signup`), broker);
    await assert(
      signup.status === 'needs_human' && signup.reason === 'portal_account_create_grant_required',
      `signup did not fail closed without version-bound account consent: ${signup.status}/${signup.reason}`,
    );

    await page.goto(`${base}/email-start`, { waitUntil: 'domcontentloaded' });
    const multistep = await attemptAccountAutomation(page, queueItem(`${base}/email-start`), broker);
    await assert(
      multistep.status === 'needs_human' && multistep.reason === 'portal_account_create_grant_required',
      `multistep signup did not fail closed without version-bound account consent: ${multistep.status}/${multistep.reason}`,
    );

    await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
    const login = await attemptAccountAutomation(page, queueItem(`${base}/login`), broker);
    await assert(login.status === 'continued', `login did not continue: ${login.reason}`);
    await assert(page.url().includes('/apply'), `login did not reach apply page: ${page.url()}`);

    await page.locator('textarea').fill('Jag är intresserad av rollen och kan bidra direkt.');
    await page.locator('input[name=phone]').fill('0701234567');
    const beforeSubmit = page.url();
    const submit = await clickSubmit(page, async () => true);
    await assert(submit.clicked, `submit was not clicked: ${submit.strategy}`);
    await page.waitForURL(/\/thanks(?:$|\?)/, { timeout: 10_000 });
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 });
    await assert(
      !(await verifySubmitted(page, beforeSubmit)),
      'generic thank-you text must remain unverified without qualified host evidence',
    );

    log.info('auth-smoke ok: account creation failed closed; brokered login and authorized submit passed; generic thanks stayed unverified');
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (server.listening) server.close();
  }
}

run().catch((error) => {
  log.error({
    message: 'auth-smoke failed',
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
});
