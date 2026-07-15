import {
  contentHash,
  sourceFetchFailure,
  SourceRequestError,
  type JobSource,
  type RawJob,
  type SourceFetchRequest,
  type SourceFetchResult,
} from './types';

export interface PreparedSourceFetch {
  sourceId: string;
  cursorStateId: string;
  runId: string;
  expectedCursor: string | null;
  probe: boolean;
}

export interface SourceFetchGate {
  prepared: PreparedSourceFetch | null;
  result: SourceFetchResult | null;
}

export interface CompletedSourceFetch {
  prepared: PreparedSourceFetch;
  result: SourceFetchResult;
}

export interface SourceFetchStore {
  prepare(sourceId: string, request: Omit<SourceFetchRequest, 'cursor'>): Promise<SourceFetchGate>;
  recordFetchFailure(attempt: CompletedSourceFetch): Promise<void>;
  commitSuccessfulFetches(attempts: CompletedSourceFetch[]): Promise<void>;
  recordProcessingFailure(attempts: CompletedSourceFetch[], error: unknown): Promise<void>;
}

export interface SourceCollectionEntry {
  source: string;
  attempted: boolean;
  result: SourceFetchResult;
}

export interface SourceCollectionResult<T> {
  items: RawJob[];
  sources: SourceCollectionEntry[];
  processed: T;
}

function normalizeResult(value: unknown, expectedCursor: string | null): SourceFetchResult {
  if (!value || typeof value !== 'object') {
    return sourceFetchFailure(expectedCursor, new SourceRequestError('INVALID_RESPONSE', 'Source returned a non-object result'));
  }
  const candidate = value as Partial<SourceFetchResult>;
  const healthOk = candidate.health === 'HEALTHY' || candidate.health === 'DEGRADED' || candidate.health === 'UNAVAILABLE';
  const cursorOk = candidate.nextCursor === null || typeof candidate.nextCursor === 'string';
  const retryOk = candidate.retryAt === null
    || (typeof candidate.retryAt === 'string' && !Number.isNaN(new Date(candidate.retryAt).getTime()));
  if (!Array.isArray(candidate.items) || typeof candidate.exhausted !== 'boolean' || !healthOk || !cursorOk || !retryOk) {
    return sourceFetchFailure(expectedCursor, new SourceRequestError('INVALID_RESPONSE', 'Source returned an invalid fetch contract'));
  }
  if (candidate.health === 'UNAVAILABLE') {
    return {
      items: [],
      nextCursor: expectedCursor,
      exhausted: false,
      health: 'UNAVAILABLE',
      errorCode: candidate.errorCode ?? 'UNKNOWN',
      retryAt: candidate.retryAt ?? null,
    };
  }
  // A healthy non-terminal page must advance its opaque cursor. Otherwise the
  // same page would be processed forever after each successful commit.
  if (!candidate.exhausted && candidate.nextCursor === expectedCursor) {
    return sourceFetchFailure(expectedCursor, new SourceRequestError('INVALID_RESPONSE', 'Source cursor did not advance'));
  }
  return {
    items: candidate.items,
    nextCursor: candidate.nextCursor as string | null,
    exhausted: candidate.exhausted,
    health: candidate.health as SourceFetchResult['health'],
    errorCode: candidate.errorCode ?? null,
    retryAt: candidate.retryAt ?? null,
  };
}

/**
 * Fetch and process a source batch with a two-phase cursor checkpoint:
 * adapters fetch first, the caller durably processes/deduplicates the items,
 * and only then does the store CAS-commit each source cursor.
 */
export async function runSourceCollection<T>(input: {
  sources: JobSource[];
  query: string;
  limitPerSource: number;
  store: SourceFetchStore;
  process: (items: RawJob[], sources: SourceCollectionEntry[]) => Promise<T>;
}): Promise<SourceCollectionResult<T>> {
  const request = {
    query: input.query,
    limit: Math.max(1, input.limitPerSource),
  };
  const successful: CompletedSourceFetch[] = [];
  const sources = await Promise.all(input.sources.map(async (source): Promise<SourceCollectionEntry> => {
    const gate = await input.store.prepare(source.id, request);
    if (!gate.prepared) {
      if (!gate.result) throw new Error(`SOURCE_GATE_WITHOUT_RESULT:${source.id}`);
      return { source: source.id, attempted: false, result: gate.result };
    }

    const sourceRequest: SourceFetchRequest = { ...request, cursor: gate.prepared.expectedCursor };
    let result: SourceFetchResult;
    try {
      result = normalizeResult(await source.fetch(sourceRequest), gate.prepared.expectedCursor);
    } catch (error) {
      result = sourceFetchFailure(gate.prepared.expectedCursor, error);
    }
    const attempt = { prepared: gate.prepared, result };
    if (result.health === 'UNAVAILABLE') {
      await input.store.recordFetchFailure(attempt);
    } else {
      successful.push(attempt);
    }
    return { source: source.id, attempted: true, result };
  }));

  const seen = new Set<string>();
  const items: RawJob[] = [];
  for (const source of sources) {
    for (const item of source.result.items) {
      const key = item.contentHash || contentHash(item);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  }

  let processed: T;
  try {
    processed = await input.process(items, sources);
  } catch (error) {
    await input.store.recordProcessingFailure(successful, error).catch(() => {});
    throw error;
  }

  try {
    await input.store.commitSuccessfulFetches(successful);
  } catch (error) {
    await input.store.recordProcessingFailure(successful, error).catch(() => {});
    throw error;
  }
  return { items, sources, processed };
}
