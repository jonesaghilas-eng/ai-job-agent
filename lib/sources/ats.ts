import * as cheerio from 'cheerio';
import {
  canonicalJobUrl,
  contentHash,
  numericSourceCursor,
  sourceFetchFailure,
  sourceFetchSuccess,
  SourceRequestError,
  type JobSource,
  type RawJob,
  type SourceFetchResult,
} from './types';

type ConfigEntry = { company: string; value: string };

function entries(name: string): ConfigEntry[] {
  return (process.env[name] ?? '')
    .split(/[\n,]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const index = part.indexOf('=');
      if (index < 0) return { company: part, value: part };
      return { company: part.slice(0, index).trim(), value: part.slice(index + 1).trim() };
    })
    .filter((entry) => entry.company && entry.value);
}

function matches(query: string, job: Pick<RawJob, 'title' | 'description' | 'location'>): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter((term) => term.length > 2);
  if (!terms.length) return true;
  const text = `${job.title} ${job.description} ${job.location ?? ''}`.toLowerCase();
  return terms.some((term) => text.includes(term));
}

function finalize(job: RawJob): RawJob {
  const canonicalUrl = canonicalJobUrl(job.canonicalUrl || job.url);
  return { ...job, url: canonicalUrl, canonicalUrl, contentHash: job.contentHash || contentHash(job) };
}

async function json<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw SourceRequestError.fromResponse(response);
  return response.json() as Promise<T>;
}

function pagedResult(items: RawJob[], offset: number, limit: number): SourceFetchResult {
  const page = items.slice(offset, offset + limit);
  return sourceFetchSuccess(page, String(offset + limit), offset + page.length >= items.length);
}

export const greenhouseSource: JobSource = {
  id: 'greenhouse',
  isEnabled: () => entries('NEXUS_GREENHOUSE_BOARDS').length > 0,
  async fetch(request) {
    const offset = numericSourceCursor(request.cursor);
    try {
      const batches = await Promise.all(entries('NEXUS_GREENHOUSE_BOARDS').map(async ({ company, value: board }) => {
        const data = await json<{ jobs?: Array<{ id: number; title: string; absolute_url: string; content?: string; location?: { name?: string } }> }>(
          `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs?content=true`,
        );
        return (data.jobs ?? []).map((job) => finalize({
          title: job.title,
          company,
          description: job.content?.replace(/<[^>]+>/g, ' ') || '',
          url: job.absolute_url,
          location: job.location?.name ?? null,
          applyMethod: 'FORM',
          applyTarget: job.absolute_url,
          source: 'greenhouse',
          externalId: String(job.id),
        }));
      }));
      return pagedResult(batches.flat().filter((job) => matches(request.query, job)), offset, request.limit);
    } catch (error) {
      return sourceFetchFailure(request.cursor, error);
    }
  },
};

export const leverSource: JobSource = {
  id: 'lever',
  isEnabled: () => entries('NEXUS_LEVER_SITES').length > 0,
  async fetch(request) {
    const offset = numericSourceCursor(request.cursor);
    try {
      const batches = await Promise.all(entries('NEXUS_LEVER_SITES').map(async ({ company, value: site }) => {
        const data = await json<Array<{ id: string; text: string; hostedUrl: string; descriptionPlain?: string; categories?: { location?: string } }>>(
          `https://api.lever.co/v0/postings/${encodeURIComponent(site)}?mode=json`,
        );
        return data.map((job) => finalize({
          title: job.text,
          company,
          description: job.descriptionPlain || '',
          url: job.hostedUrl,
          location: job.categories?.location ?? null,
          applyMethod: 'FORM',
          applyTarget: `${job.hostedUrl}/apply`,
          source: 'lever',
          externalId: job.id,
        }));
      }));
      return pagedResult(batches.flat().filter((job) => matches(request.query, job)), offset, request.limit);
    } catch (error) {
      return sourceFetchFailure(request.cursor, error);
    }
  },
};

export const ashbySource: JobSource = {
  id: 'ashby',
  isEnabled: () => entries('NEXUS_ASHBY_BOARDS').length > 0,
  async fetch(request) {
    const offset = numericSourceCursor(request.cursor);
    try {
      const batches = await Promise.all(entries('NEXUS_ASHBY_BOARDS').map(async ({ company, value: board }) => {
        const data = await json<{ jobs?: Array<{ id: string; title: string; jobUrl: string; applyUrl?: string; descriptionPlain?: string; location?: string }> }>(
          `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}`,
        );
        return (data.jobs ?? []).map((job) => finalize({
          title: job.title,
          company,
          description: job.descriptionPlain || '',
          url: job.jobUrl,
          location: job.location ?? null,
          applyMethod: 'FORM',
          applyTarget: job.applyUrl || job.jobUrl,
          source: 'ashby',
          externalId: job.id,
        }));
      }));
      return pagedResult(batches.flat().filter((job) => matches(request.query, job)), offset, request.limit);
    } catch (error) {
      return sourceFetchFailure(request.cursor, error);
    }
  },
};

type JsonLd = Record<string, unknown>;

function jobPosting(value: unknown): JsonLd | null {
  if (!value || typeof value !== 'object') return null;
  const object = value as JsonLd;
  if (object['@type'] === 'JobPosting') return object;
  const graph = Array.isArray(object['@graph']) ? object['@graph'] : [];
  return graph.map(jobPosting).find(Boolean) ?? null;
}

async function fetchTeamtailorJob(company: string, url: string): Promise<RawJob | null> {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { Accept: 'text/html' } });
  if (response.status === 404 || response.status === 410) return null;
  if (!response.ok) throw SourceRequestError.fromResponse(response);
  const $ = cheerio.load(await response.text());
  let posting: JsonLd | null = null;
  $('script[type="application/ld+json"]').each((_, element) => {
    if (posting) return;
    try { posting = jobPosting(JSON.parse($(element).text())); } catch { /* invalid third-party JSON-LD */ }
  });
  const parsedPosting = posting as JsonLd | null;
  const title = String(parsedPosting?.title || $('h1').first().text()).trim();
  if (!title) return null;
  const organization = parsedPosting?.hiringOrganization as JsonLd | undefined;
  const location = parsedPosting?.jobLocation as JsonLd | JsonLd[] | undefined;
  const firstLocation = Array.isArray(location) ? location[0] : location;
  const address = firstLocation?.address as JsonLd | undefined;
  return finalize({
    title,
    company: String(organization?.name || company).trim(),
    description: String(parsedPosting?.description || $('[data-job-description], .job-description').first().text()).replace(/<[^>]+>/g, ' ').trim(),
    url,
    location: String(address?.addressLocality || address?.addressRegion || '').trim() || null,
    applyMethod: 'FORM',
    applyTarget: url,
    source: 'teamtailor',
    externalId: String(parsedPosting?.identifier || url.split('/').filter(Boolean).pop() || url),
  });
}

export const teamtailorSource: JobSource = {
  id: 'teamtailor',
  isEnabled: () => entries('NEXUS_TEAMTAILOR_SITES').length > 0,
  async fetch(request) {
    const offset = numericSourceCursor(request.cursor);
    try {
      const links: Array<{ company: string; url: string }> = [];
      for (const { company, value } of entries('NEXUS_TEAMTAILOR_SITES')) {
        const base = value.replace(/\/+$/, '');
        const response = await fetch(`${base}/jobs`, { signal: AbortSignal.timeout(20_000), headers: { Accept: 'text/html' } });
        if (!response.ok) throw SourceRequestError.fromResponse(response);
        const $ = cheerio.load(await response.text());
        $('a[href*="/jobs/"]').each((_, element) => {
          const href = $(element).attr('href');
          if (!href) return;
          const url = canonicalJobUrl(new URL(href, base).toString());
          if (!links.some((link) => link.url === url)) links.push({ company, url });
        });
      }
      // Detail pages can disappear between list and fetch. Consume the selected
      // link window, not the number of surviving jobs, so the cursor never loops.
      const selected = links.slice(offset, offset + Math.max(request.limit * 2, request.limit));
      const jobs = (await Promise.all(selected.map((link) => fetchTeamtailorJob(link.company, link.url))))
        .filter((job): job is RawJob => Boolean(job))
        .filter((job) => matches(request.query, job))
        .slice(0, request.limit);
      return sourceFetchSuccess(jobs, String(offset + selected.length), offset + selected.length >= links.length);
    } catch (error) {
      return sourceFetchFailure(request.cursor, error);
    }
  },
};
