import {
  numericSourceCursor,
  sourceFetchFailure,
  sourceFetchSuccess,
  SourceRequestError,
  type JobSource,
  type RawJob,
} from './types';

interface AdzunaResult {
  title?: string;
  description?: string;
  redirect_url?: string;
  company?: { display_name?: string };
  location?: { display_name?: string };
}

interface AdzunaResponse {
  count?: number;
  results?: AdzunaResult[];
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
  async fetch(request) {
    const appId = process.env.ADZUNA_APP_ID;
    const appKey = process.env.ADZUNA_APP_KEY;
    if (!appId || !appKey) {
      return sourceFetchFailure(request.cursor, new Error('ADZUNA_CONFIG_MISSING'));
    }

    const country = process.env.ADZUNA_COUNTRY || 'gb';
    const offset = numericSourceCursor(request.cursor);
    const page = Math.floor(offset / Math.max(1, request.limit)) + 1; // Adzuna paginates by page number
    const params = new URLSearchParams({
      app_id: appId,
      app_key: appKey,
      what: request.query,
      results_per_page: String(request.limit),
      'content-type': 'application/json',
    });
    const url = `https://api.adzuna.com/v1/api/jobs/${country}/search/${page}?${params.toString()}`;

    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { Accept: 'application/json' } });
      if (!res.ok) throw SourceRequestError.fromResponse(res);
      const data = await res.json() as AdzunaResponse;
      const results = data.results ?? [];
      const items = results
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
      const nextOffset = offset + request.limit;
      const exhausted = results.length < request.limit
        || (typeof data.count === 'number' && nextOffset >= data.count);
      return sourceFetchSuccess(items, String(nextOffset), exhausted);
    } catch (error) {
      return sourceFetchFailure(request.cursor, error);
    }
  },
};
