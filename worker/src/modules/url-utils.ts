/**
 * URL utility functions for the Nexus apply worker.
 *
 * Provider detection, URL normalisation, embedded-application extraction,
 * and page-root helpers — pure functions with no side effects beyond DOM
 * reads inside `extractEmbeddedApplicationInfo`.
 */

import type { Page } from 'playwright';
import type { QueueItem, BrowserHealth, EmbeddedApplicationInfo } from './types.js';

// ── Provider detection ─────────────────────────────────────────────────────

/**
 * Heuristic provider label from the apply URL. Used to route engine choice
 * and to look up per-provider browser-health records.
 */
export function providerForUrl(url: string): string {
  const u = url.toLowerCase();
  if (/teamtailor/.test(u)) return 'Teamtailor';
  if (/linkedin/.test(u)) return 'LinkedIn';
  if (/arbetsformedlingen|platsbanken|jobtech/.test(u)) return 'Platsbanken';
  if (/workday|myworkdayjobs/.test(u)) return 'Workday';
  if (/greenhouse/.test(u)) return 'Greenhouse';
  return 'Generic';
}

// ── URL normalisation ──────────────────────────────────────────────────────

/** Fix known broken locale paths on specific providers. */
export function normalizeApplyUrl(url: string): string {
  if (/careers\.oniverse\.it\/en-US\//i.test(url)) return url.replace('/en-US/', '/en-GB/');
  return url;
}

/** Decode JSON-embedded URL escapes (\\u0026 → &, \\/ → /, etc.). */
export function decodeEmbeddedUrl(raw: string): string {
  return raw
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .replace(/&amp;/g, '&')
    .trim();
}

/**
 * Resolve a (possibly embedded/relative) URL against a base URL.
 * Returns `undefined` for javascript: / # links; passes mailto: through.
 */
export function absolutizeUrl(raw: string, baseUrl: string): string | undefined {
  const decoded = decodeEmbeddedUrl(raw);
  if (!decoded || /^(javascript:|#)/i.test(decoded)) return undefined;
  if (/^mailto:/i.test(decoded)) return decoded;
  try {
    return new URL(decoded, baseUrl).toString();
  } catch {
    return undefined;
  }
}

// ── Job-closed detection ───────────────────────────────────────────────────

/** True when the page text strongly signals the job is no longer open. */
export function isJobClosedText(value: string | null | undefined): boolean {
  return /(job closed|already been filled|has been filled|filled \("|no longer accepting applications|not currently accepting applications|position (has been )?filled|jobbet .*tillsatt|jobbet .*tillsatts|tjänsten är tillsatt|tjänsten har tillsatts|tillsatts|tillsatt|ansökning(en)? (är )?stängd|tar inte emot ansökningar|sista ansökningsdag har passerat|annonsen är stängd|jobbannonsen är inte längre tillgänglig|annonsen är inte längre tillgänglig|positionen är inte längre|sidan kunde inte hittas|sidan har tagits bort|annonsen kunde inte hittas|page not found|job not found)/i.test(
    value ?? '',
  );
}

// ── Embedded application extraction ────────────────────────────────────────

/**
 * Scan the page (text + HTML) for an embedded application URL and check
 * whether the job is closed. Used on listing pages that wrap the real ATS
 * inside JSON or a script tag.
 */
export async function extractEmbeddedApplicationInfo(page: Page): Promise<EmbeddedApplicationInfo> {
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
      if (/apply|application|candidate|jobs?|career|talkpu\.sh|teamtailor|workday|greenhouse|lever|smartrecruiters|mailto:/.test(lower))
        score += 80;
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

// ── Browser health lookup ──────────────────────────────────────────────────

/** Return the cached browser-health record for the provider of an item's URL. */
export function healthForApplyUrl(item: QueueItem): BrowserHealth | null {
  const provider = providerForUrl(item.applyUrl);
  return item.browserHealth?.find((h) => h.provider === provider) ?? null;
}

// pageRoots is now in browser-session.ts (single canonical location).
