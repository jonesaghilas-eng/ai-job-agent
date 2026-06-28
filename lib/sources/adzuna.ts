import type { JobSource, RawJob } from './types';

interface AdzunaResult {
  title?: string;
  description?: string;
  redirect_url?: string;
  company?: { display_name?: string };
  location?: { display_name?: string };
}

/**
 * Adzuna global aggregator. Optional — enabled only when ADZUNA_APP_ID/KEY are
 * set. Note: Adzuna does not cover Sweden; it adds international/remote breadth.
 * Country is configurable (default "gb"). Applications are always EXTERNAL (the
 * redirect URL), since Adzuna does not expose an apply email.
 */
export const adzunaSource: JobSource = {
  id: 'adzuna',
  isEnabled: () => Boolean(process.env.ADZUNA_APP_ID && process.env.ADZUNA_APP_KEY),
  async fetch(query, limit, offset = 0) {
    const appId = process.env.ADZUNA_APP_ID;
    const appKey = process.env.ADZUNA_APP_KEY;
    if (!appId || !appKey) return [];

    const country = process.env.ADZUNA_COUNTRY || 'gb';
    const page = Math.floor(offset / Math.max(1, limit)) + 1; // Adzuna paginates by page number
    const params = new URLSearchParams({
      app_id: appId,
      app_key: appKey,
      what: query,
      results_per_page: String(limit),
      'content-type': 'application/json',
    });
    const url = `https://api.adzuna.com/v1/api/jobs/${country}/search/${page}?${params.toString()}`;

    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) {
        console.error('Adzuna fetch failed', res.status, res.statusText);
        return [];
      }
      const data: { results?: AdzunaResult[] } = await res.json();
      return (data.results ?? [])
        .filter((r): r is AdzunaResult & { redirect_url: string } => Boolean(r.redirect_url))
        .map((r): RawJob => ({
          title: r.title || 'Unknown Title',
          company: r.company?.display_name || 'Unknown Company',
          description: r.description || 'No description provided.',
          url: r.redirect_url,
          location: r.location?.display_name || null,
          applyMethod: 'EXTERNAL',
          applyTarget: r.redirect_url,
          source: 'adzuna',
        }));
    } catch (error) {
      console.error('Adzuna error:', error);
      return [];
    }
  },
};
