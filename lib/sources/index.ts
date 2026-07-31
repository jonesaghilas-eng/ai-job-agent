import { platsbankenSource } from './platsbanken';
import { adzunaSource } from './adzuna';
import { ashbySource, greenhouseSource, leverSource, teamtailorSource } from './ats';
import { runSourceCollection, type SourceCollectionEntry, type SourceCollectionResult } from './coordinator';
import { createPrismaSourceFetchStore } from './state';
import type { JobSource, RawJob } from './types';
import { prisma } from '@/lib/db';

export type {
  JobSource,
  RawJob,
  SourceErrorCode,
  SourceFetchRequest,
  SourceFetchResult,
  SourceHealth,
} from './types';
export type { SourceCollectionEntry, SourceCollectionResult } from './coordinator';

// Order = dedupe priority. Platsbanken first (richest: email applications).
const SOURCES: JobSource[] = [platsbankenSource, teamtailorSource, greenhouseSource, leverSource, ashbySource, adzunaSource];

const SOURCE_LABELS: Record<string, string> = {
  platsbanken: 'Platsbanken',
  teamtailor: 'Teamtailor',
  greenhouse: 'Greenhouse',
  lever: 'Lever',
  ashby: 'Ashby',
  adzuna: 'Adzuna',
};

export function listSourceCapabilities() {
  return SOURCES.map((source) => ({
    id: source.id,
    displayName: SOURCE_LABELS[source.id] ?? source.id,
    runtimeConfigured: source.isEnabled(),
  }));
}

/** Ids of the sources currently usable (config present) — for the session plan UI. */
export function listEnabledSources(): string[] {
  return SOURCES.filter((s) => s.isEnabled()).map((s) => s.id);
}

/**
 * Fetch every enabled source and let the caller durably process the merged
 * batch before source cursors are committed. A failed source keeps its cursor
 * and opens a cooldown/half-open breaker without blocking healthy sources.
 */
export async function fetchAllSources<T>(input: {
  userId: string;
  scopeId: string;
  query: string;
  limitPerSource: number;
}, process: (items: RawJob[], sources: SourceCollectionEntry[]) => Promise<T>): Promise<SourceCollectionResult<T>> {
  const configured = await prisma.jobSourceConfig.findMany({
    where: { user_id: input.userId },
    orderBy: { updated_at: 'desc' },
  });
  const explicit = new Map<string, boolean>();
  for (const row of configured) if (!explicit.has(row.source)) explicit.set(row.source, row.enabled);
  const enabled = SOURCES.filter((source) => source.isEnabled() && explicit.get(source.id) !== false);
  return runSourceCollection({
    sources: enabled,
    query: input.query,
    limitPerSource: input.limitPerSource,
    store: createPrismaSourceFetchStore({ userId: input.userId, scopeId: input.scopeId }),
    process,
  });
}
