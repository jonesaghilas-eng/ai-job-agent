import { prisma } from '../db';
import { platsbankenSource } from './platsbanken';
import { adzunaSource } from './adzuna';
import { contentHash, type JobSource, type RawJob } from './types';

export type { RawJob, JobSource } from './types';

// Order = dedupe priority. Platsbanken first (richest: email applications).
const SOURCES: JobSource[] = [platsbankenSource, adzunaSource];

/** Ids of the sources currently usable (config present) — for the session plan UI. */
export function listEnabledSources(): string[] {
  return SOURCES.filter((s) => s.isEnabled()).map((s) => s.id);
}

// Circuit breaker: if a source's last N runs all FAILED, skip it this round.
const BREAKER_THRESHOLD = 3;

async function isCircuitOpen(source: string): Promise<boolean> {
  const recent = await prisma.sourceRun.findMany({
    where: { source },
    orderBy: { started_at: 'desc' },
    take: BREAKER_THRESHOLD,
    select: { status: true },
  });
  return recent.length >= BREAKER_THRESHOLD && recent.every((r) => r.status === 'FAILED');
}

/** Fetch one source with health tracking + circuit breaker. Never throws. */
async function fetchWithHealth(s: JobSource, query: string, limit: number, offset: number): Promise<RawJob[]> {
  if (await isCircuitOpen(s.id)) {
    console.warn(`Circuit open for source "${s.id}" — skipping this round.`);
    return [];
  }
  const run = await prisma.sourceRun.create({ data: { source: s.id, status: 'OK' } }).catch(() => null);
  try {
    const jobs = await s.fetch(query, limit, offset);
    if (run) {
      await prisma.sourceRun
        .update({ where: { id: run.id }, data: { status: 'OK', fetched: jobs.length, finished_at: new Date() } })
        .catch(() => {});
    }
    return jobs;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (run) {
      await prisma.sourceRun
        .update({ where: { id: run.id }, data: { status: 'FAILED', error: msg, finished_at: new Date() } })
        .catch(() => {});
    }
    console.error(`Source "${s.id}" failed:`, msg);
    return [];
  }
}

/**
 * Fetch from every enabled source, normalize, and dedupe by content hash.
 * A failing source is recorded (SourceRun) and never blocks the others; a
 * repeatedly-failing source is skipped by the circuit breaker.
 */
export async function fetchAllSources(query: string, limitPerSource: number, offset = 0): Promise<RawJob[]> {
  const enabled = SOURCES.filter((s) => s.isEnabled());
  const results = await Promise.all(enabled.map((s) => fetchWithHealth(s, query, limitPerSource, offset)));

  const seen = new Set<string>();
  const merged: RawJob[] = [];
  for (const jobs of results) {
    for (const job of jobs) {
      const key = contentHash(job);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(job);
    }
  }
  return merged;
}
