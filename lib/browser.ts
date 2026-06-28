import type { User } from '@prisma/client';
import { prisma } from './db';
import { parsePreferences, sanitizePreferences } from './preferences';

/**
 * Apply-browser (Browserbase) wiring so the autonomous agent has its own
 * persistent, signed-in, anti-bot browser — configured entirely from the app UI.
 *
 * The operator sets ONE central key (BROWSERBASE_API_KEY + BROWSERBASE_PROJECT_ID
 * in the app env). Each user gets their OWN persistent context (one-time login via
 * a live-view link), whose id is stored in their preferences. No CLI, no per-user
 * keys.
 */

const BB_API = 'https://api.browserbase.com/v1';
const apiKey = () => process.env.BROWSERBASE_API_KEY ?? '';
const projectId = () => process.env.BROWSERBASE_PROJECT_ID ?? '';

/** True when the operator has wired a central Browserbase key — i.e. the feature is available. */
export function browserConfigured(): boolean {
  return Boolean(apiKey() && projectId());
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
    throw new Error(`Browserbase ${path} failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export interface BrowserStatus {
  configured: boolean; // operator wired a central key
  connected: boolean; // this user has a persistent context (logged in at least once)
}

export function browserStatus(user: User): BrowserStatus {
  const prefs = parsePreferences(user.preferences_json);
  return { configured: browserConfigured(), connected: Boolean(prefs.browserbase_context_id) };
}

/**
 * Start a one-time sign-in: ensure the user has a persistent context, open a
 * session on it, and return a live-view URL the user opens to log in (LinkedIn
 * etc.). The login persists on the context for all future autonomous runs.
 */
export async function connectBrowser(user: User): Promise<{ liveViewUrl: string; contextId: string }> {
  if (!browserConfigured()) {
    throw new Error('Apply-browser is not enabled yet (operator must set BROWSERBASE_API_KEY).');
  }
  const prefs = parsePreferences(user.preferences_json);
  let contextId = prefs.browserbase_context_id;

  if (!contextId) {
    const ctx = await bb<{ id: string }>('/contexts', {
      method: 'POST',
      body: JSON.stringify({ projectId: projectId() }),
    });
    contextId = ctx.id;
    const updated = sanitizePreferences({ browserbase_context_id: contextId }, prefs);
    await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(updated) } });
  }

  const session = await bb<{ id: string }>('/sessions', {
    method: 'POST',
    body: JSON.stringify({
      projectId: projectId(),
      keepAlive: true,
      browserSettings: { context: { id: contextId, persist: true } },
    }),
  });
  const debug = await bb<{ debuggerFullscreenUrl: string }>(`/sessions/${session.id}/debug`);
  return { liveViewUrl: debug.debuggerFullscreenUrl, contextId };
}
