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
}

/** A pluggable job source. New boards = a new module implementing this. */
export interface JobSource {
  id: string;
  /** Skip the source when its credentials/config are missing. */
  isEnabled(): boolean;
  fetch(query: string, limit: number, offset?: number): Promise<RawJob[]>;
}

/** Stable dedupe key across sources (same ad from Platsbanken + Adzuna collapses). */
export function contentHash(job: Pick<RawJob, 'title' | 'company' | 'location'>): string {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  const key = [norm(job.title), norm(job.company), norm(job.location ?? '')].join('|');
  return crypto.createHash('sha256').update(key).digest('hex');
}
