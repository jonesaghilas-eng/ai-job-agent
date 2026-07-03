import type { User } from '@prisma/client';
import type { Page } from 'playwright';
import { prisma } from './db';
import {
  parsePreferences,
  sanitizePreferences,
  type BrowserProviderHealth,
  type BrowserProviderStatus,
} from './preferences';

/**
 * Apply-browser (Browserbase) wiring so the autonomous agent has its own
 * persistent, signed-in, anti-bot browser — configured entirely from the app UI.
 *
 * The operator sets ONE central key (BROWSERBASE_API_KEY in the app env).
 * BROWSERBASE_PROJECT_ID is accepted as an optional compatibility fallback for
 * older SDK/API behavior, but Browserbase can infer the project from the API key.
 * Each user gets their OWN persistent context (one-time login via a live-view
 * link), whose id is stored in their preferences. No per-user keys.
 */

const BB_API = 'https://api.browserbase.com/v1';
const apiKey = () => process.env.BROWSERBASE_API_KEY ?? '';
const projectId = () => process.env.BROWSERBASE_PROJECT_ID ?? '';
const projectBody = () => (projectId() ? { projectId: projectId() } : {});

export class BrowserbaseApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(path: string, status: number, body: string) {
    const quota = status === 402;
    super(quota
      ? `Browserbase-kvot slut (402). Lokal worker kan fortsätta, men live login-browser/session-check är avstängt tills kvoten är löst.`
      : `Browserbase ${path} failed (${status})${body ? `: ${body.slice(0, 240)}` : ''}`);
    this.name = 'BrowserbaseApiError';
    this.status = status;
    this.body = body;
  }

  get quotaExhausted(): boolean {
    return this.status === 402;
  }
}

export function isBrowserbaseQuotaError(error: unknown): error is BrowserbaseApiError {
  return error instanceof BrowserbaseApiError && error.quotaExhausted;
}

/** True when the operator has wired a central Browserbase key — i.e. the feature is available. */
export function browserConfigured(): boolean {
  return Boolean(apiKey());
}

async function bb<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BB_API}${path}`, {
    ...init,
    headers: {
      'X-BB-API-Key': apiKey(),
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new BrowserbaseApiError(path, res.status, body);
  }
  return (await res.json()) as T;
}

export interface BrowserStatus {
  configured: boolean; // operator wired a central key
  connected: boolean; // this user has a persistent context (logged in at least once)
  lastCheckedAt: string | null;
  health: BrowserProviderHealth[];
  missingEnv: string[];
}

export const APPLY_BROWSER_PROVIDERS = [
  {
    provider: 'Teamtailor',
    loginUrl: 'https://app.teamtailor.com/users/sign_in',
    loggedIn: [/dashboard|jobs|companies/i],
    loggedOut: [/sign in|log in|email|password|forgot/i],
  },
  {
    provider: 'LinkedIn',
    loginUrl: 'https://www.linkedin.com/feed/',
    loggedIn: [/feed|mynetwork|jobs/i],
    loggedOut: [/sign in|join now|login|session_key/i],
  },
  {
    provider: 'Platsbanken',
    loginUrl: 'https://arbetsformedlingen.se/for-arbetssokande/mina-sidor',
    loggedIn: [/mina sidor|profil|aktivitetsrapport/i],
    loggedOut: [/logga in|bankid|mobilt bankid/i],
  },
  {
    provider: 'Workday',
    loginUrl: 'https://www.myworkday.com/',
    loggedIn: [/candidate home|my applications|profile/i],
    loggedOut: [/sign in|login|create account|candidate/i],
  },
  {
    provider: 'Greenhouse',
    loginUrl: 'https://www.greenhouse.com/',
    loggedIn: [/dashboard|account|profile/i],
    loggedOut: [/sign in|login/i],
  },
  {
    provider: 'Generic',
    loginUrl: 'https://www.google.com/search?q=jobs',
    loggedIn: [],
    loggedOut: [],
  },
] as const;

function providerByName(provider?: string | null): (typeof APPLY_BROWSER_PROVIDERS)[number] | null {
  if (!provider) return null;
  const wanted = provider.toLowerCase();
  return APPLY_BROWSER_PROVIDERS.find((p) => p.provider.toLowerCase() === wanted) ?? null;
}

export function browserStatus(user: User): BrowserStatus {
  const prefs = parsePreferences(user.preferences_json);
  const missingEnv = [
    apiKey() ? null : 'BROWSERBASE_API_KEY',
  ].filter((v): v is string => Boolean(v));
  const lastCheckedAt = prefs.browser_health
    .map((h) => h.lastCheckedAt)
    .filter((v): v is string => Boolean(v))
    .sort()
    .at(-1) ?? null;
  const byProvider = new Map(prefs.browser_health.map((h) => [h.provider, h]));
  const health = APPLY_BROWSER_PROVIDERS.map((p) => byProvider.get(p.provider) ?? {
    provider: p.provider,
    status: 'unknown' as const,
    lastCheckedAt: null,
    loginUrl: p.loginUrl,
    detail: null,
  });
  return { configured: browserConfigured(), connected: Boolean(prefs.browserbase_context_id), lastCheckedAt, health, missingEnv };
}

/**
 * Start a one-time sign-in: ensure the user has a persistent context, open a
 * session on it, and return a live-view URL the user opens to log in (LinkedIn
 * etc.). The login persists on the context for all future autonomous runs.
 */
export async function connectBrowser(user: User, providerName?: string | null): Promise<{ liveViewUrl: string; contextId: string; sessionId: string; connectUrl: string | null }> {
  if (!browserConfigured()) {
    throw new Error('Apply-browser is not enabled yet (operator must set BROWSERBASE_API_KEY).');
  }
  const contextId = await ensureBrowserbaseContext(user);
  if (!contextId) throw new Error('Apply-browser is not enabled yet (operator must set BROWSERBASE_API_KEY).');

  const session = await bb<{ id: string; connectUrl?: string }>('/sessions', {
    method: 'POST',
    body: JSON.stringify({
      ...projectBody(),
      keepAlive: true,
      browserSettings: { context: { id: contextId, persist: true } },
    }),
  });

  const provider = providerByName(providerName);
  if (provider && session.connectUrl) {
    const { chromium } = await import('playwright');
    const browser = await chromium.connectOverCDP(session.connectUrl);
    try {
      const context = browser.contexts()[0] ?? (await browser.newContext());
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(provider.loginUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    } finally {
      await browser.close().catch(() => {});
    }
  }

  const debug = await bb<{ debuggerFullscreenUrl: string }>(`/sessions/${session.id}/debug`);
  return { liveViewUrl: debug.debuggerFullscreenUrl, contextId, sessionId: session.id, connectUrl: session.connectUrl ?? null };
}

/**
 * After the user logged in inside the live view: read her REAL cookies from that
 * live Browserbase session so we can reuse them for FREE local applies. Reads the
 * whole browser context (all domains touched during login/SSO).
 */
export async function harvestSessionCookies(connectUrl: string): Promise<import('./apply-session').StoredCookie[]> {
  const { chromium } = await import('playwright');
  const browser = await chromium.connectOverCDP(connectUrl);
  try {
    const context = browser.contexts()[0];
    if (!context) return [];
    const cookies = await context.cookies();
    return cookies.map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path,
      expires: c.expires > 0 ? c.expires : undefined,
      httpOnly: c.httpOnly, secure: c.secure,
      sameSite: c.sameSite as 'Strict' | 'Lax' | 'None' | undefined,
    }));
  } finally {
    await browser.close().catch(() => {});
  }
}

/** Release a keepAlive Browserbase session so it stops billing once login is done. */
export async function releaseBrowserSession(sessionId: string): Promise<void> {
  await bb(`/sessions/${sessionId}`, { method: 'POST', body: JSON.stringify({ status: 'REQUEST_RELEASE' }) }).catch(() => {});
}

export async function ensureBrowserbaseContext(user: Pick<User, 'id' | 'preferences_json'>): Promise<string | null> {
  if (!browserConfigured()) return null;
  const prefs = parsePreferences(user.preferences_json);
  if (prefs.browserbase_context_id) return prefs.browserbase_context_id;
  const ctx = await bb<{ id: string }>('/contexts', {
    method: 'POST',
    body: JSON.stringify(projectBody()),
  });
  const updated = sanitizePreferences({ browserbase_context_id: ctx.id }, prefs);
  await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(updated) } });
  return ctx.id;
}

function classifyProviderPage(provider: (typeof APPLY_BROWSER_PROVIDERS)[number], url: string, text: string): { status: BrowserProviderStatus; detail: string } {
  const haystack = `${url}\n${text}`.toLowerCase();
  if (/captcha|robot|unusual traffic|access denied|forbidden|blocked|verify you are human/.test(haystack)) {
    return { status: 'blocked', detail: 'Human verification or access block detected.' };
  }
  if (provider.loggedIn.some((r) => r.test(haystack))) return { status: 'logged_in', detail: 'Logged-in signal detected.' };
  if (provider.loggedOut.some((r) => r.test(haystack))) return { status: 'logged_out', detail: 'Login screen detected.' };
  return { status: 'unknown', detail: 'No reliable login signal detected.' };
}

async function inspectProvider(page: Page, provider: (typeof APPLY_BROWSER_PROVIDERS)[number]): Promise<BrowserProviderHealth> {
  const checkedAt = new Date().toISOString();
  try {
    await page.goto(provider.loginUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
    const text = await page.locator('body').innerText({ timeout: 4_000 }).catch(() => '');
    const result = classifyProviderPage(provider, page.url(), text.slice(0, 3000));
    return { provider: provider.provider, loginUrl: provider.loginUrl, lastCheckedAt: checkedAt, ...result };
  } catch (e) {
    return {
      provider: provider.provider,
      loginUrl: provider.loginUrl,
      lastCheckedAt: checkedAt,
      status: 'unknown',
      detail: e instanceof Error ? e.message.slice(0, 180) : 'Check failed.',
    };
  }
}

/** Open the user's persistent Browserbase context and check provider login health. */
export async function checkBrowserHealth(user: User): Promise<BrowserStatus> {
  if (!browserConfigured()) {
    throw new Error('Apply-browser is not enabled yet (operator must set BROWSERBASE_API_KEY).');
  }
  const prefs = parsePreferences(user.preferences_json);
  if (!prefs.browserbase_context_id) {
    throw new Error('Connect the apply-browser before checking sessions.');
  }

  const session = await bb<{ id: string; connectUrl?: string }>('/sessions', {
    method: 'POST',
    body: JSON.stringify({
      ...projectBody(),
      keepAlive: true,
      browserSettings: { context: { id: prefs.browserbase_context_id, persist: true } },
    }),
  });
  if (!session.connectUrl) throw new Error('Browserbase did not return a CDP URL for health check.');

  const { chromium } = await import('playwright');
  const browser = await chromium.connectOverCDP(session.connectUrl);
  try {
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const health: BrowserProviderHealth[] = [];
    for (const provider of APPLY_BROWSER_PROVIDERS) {
      const page = await context.newPage();
      health.push(await inspectProvider(page, provider));
      await page.close().catch(() => {});
    }
    const updated = sanitizePreferences({ browser_health: health }, prefs);
    await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(updated) } });
    return browserStatus({ ...user, preferences_json: JSON.stringify(updated) });
  } finally {
    await browser.close().catch(() => {});
  }
}
