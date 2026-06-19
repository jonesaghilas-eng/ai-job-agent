import { platsbankenSource } from './platsbanken';
import { adzunaSource } from './adzuna';
import { contentHash, type JobSource, type RawJob } from './types';

export type { RawJob, JobSource } from './types';

// Order = dedupe priority. Platsbanken first (richest: email applications).
const SOURCES: JobSource[] = [platsbankenSource, adzunaSource];

/**
 * Fetch from every enabled source in parallel, normalize, and dedupe by content
 * hash. A failing source never blocks the others (Promise.allSettled).
 */
export async function fetchAllSources(query: string, limitPerSource: number): Promise<RawJob[]> {
  const enabled = SOURCES.filter((s) => s.isEnabled());
  const settled = await Promise.allSettled(enabled.map((s) => s.fetch(query, limitPerSource)));

  const seen = new Set<string>();
  const merged: RawJob[] = [];
  for (const result of settled) {
    if (result.status !== 'fulfilled') {
      console.error('Source failed:', result.reason);
      continue;
    }
    for (const job of result.value) {
      const key = contentHash(job);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(job);
    }
  }
  return merged;
}
