import crypto from 'crypto';
import type { ApplyMethod } from '../scraper';

/** Normalized job shape every source must produce. */
export interface RawJob {
  title: string;
  company: string;
  description: string;
  url: string;
  location: string | null;
  applyMethod: ApplyMethod;
  applyTarget: string | null;
  /** Which source produced this (e.g. "platsbanken", "adzuna"). */
  source: string;
  externalId?: string | null;
  canonicalUrl?: string | null;
  contentHash?: string | null;
}

export type SourceHealth = 'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE';

export type SourceErrorCode =
  | 'HTTP_RATE_LIMITED'
  | 'HTTP_CLIENT_ERROR'
  | 'HTTP_SERVER_ERROR'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'INVALID_RESPONSE'
  | 'CIRCUIT_OPEN'
  | 'CIRCUIT_HALF_OPEN_BUSY'
  | 'UNKNOWN';

/** Opaque, source-owned cursor. Callers must never infer its format. */
export interface SourceFetchRequest {
  query: string;
  limit: number;
  cursor: string | null;
}

/** Every adapter returns an explicit health/cursor result; expected outages are data, not exceptions. */
export interface SourceFetchResult {
  items: RawJob[];
  nextCursor: string | null;
  exhausted: boolean;
  health: SourceHealth;
  errorCode: SourceErrorCode | null;
  retryAt: string | null;
}

/** A pluggable job source. New boards = a new module implementing this. */
export interface JobSource {
  id: string;
  /** Skip the source when its credentials/config are missing. */
  isEnabled(): boolean;
  fetch(request: SourceFetchRequest): Promise<SourceFetchResult>;
}

export class SourceRequestError extends Error {
  constructor(
    public readonly code: SourceErrorCode,
    message: string,
    public readonly retryAt: string | null = null,
  ) {
    super(message);
    this.name = 'SourceRequestError';
  }

  static fromResponse(response: Response, now = new Date()): SourceRequestError {
    const code: SourceErrorCode = response.status === 429
      ? 'HTTP_RATE_LIMITED'
      : response.status >= 500
        ? 'HTTP_SERVER_ERROR'
        : 'HTTP_CLIENT_ERROR';
    const retryHeader = response.headers.get('retry-after');
    let retryAt: string | null = null;
    if (retryHeader) {
      const seconds = Number(retryHeader);
      const parsed = Number.isFinite(seconds)
        ? new Date(now.getTime() + Math.max(0, seconds) * 1_000)
        : new Date(retryHeader);
      if (!Number.isNaN(parsed.getTime())) retryAt = parsed.toISOString();
    }
    if (code === 'HTTP_RATE_LIMITED' && !retryAt) {
      retryAt = new Date(now.getTime() + 5 * 60_000).toISOString();
    }
    return new SourceRequestError(code, `${response.status} ${response.statusText}`.trim(), retryAt);
  }
}

export function sourceFetchSuccess(
  items: RawJob[],
  nextCursor: string | null,
  exhausted: boolean,
  health: Exclude<SourceHealth, 'UNAVAILABLE'> = 'HEALTHY',
): SourceFetchResult {
  return { items, nextCursor, exhausted, health, errorCode: null, retryAt: null };
}

export function sourceFetchFailure(
  cursor: string | null,
  error: unknown,
): SourceFetchResult {
  if (error instanceof SourceRequestError) {
    return {
      items: [],
      nextCursor: cursor,
      exhausted: false,
      health: 'UNAVAILABLE',
      errorCode: error.code,
      retryAt: error.retryAt,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : '';
  const errorCode: SourceErrorCode = /timeout|timed out|abort/i.test(`${name} ${message}`)
    ? 'TIMEOUT'
    : error instanceof SyntaxError
      ? 'INVALID_RESPONSE'
      : error instanceof TypeError
        ? 'NETWORK'
        : 'UNKNOWN';
  return {
    items: [],
    nextCursor: cursor,
    exhausted: false,
    health: 'UNAVAILABLE',
    errorCode,
    retryAt: null,
  };
}

export function numericSourceCursor(cursor: string | null): number {
  if (cursor === null) return 0;
  const value = Number(cursor);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Stable dedupe key across sources (same ad from Platsbanken + Adzuna collapses). */
export function contentHash(job: Pick<RawJob, 'title' | 'company' | 'location'> & Partial<Pick<RawJob, 'description'>>): string {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  const key = [norm(job.title), norm(job.company), norm(job.location ?? ''), norm(job.description ?? '').slice(0, 1_000)].join('|');
  return crypto.createHash('sha256').update(key).digest('hex');
}

export function canonicalJobUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|ref$|source$|promotion$|gh_src$)/i.test(key)) url.searchParams.delete(key);
    }
    url.hostname = url.hostname.toLowerCase();
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.toString();
  } catch {
    return value.trim();
  }
}
