import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  runSourceCollection,
  type CompletedSourceFetch,
  type SourceFetchGate,
  type SourceFetchStore,
} from './coordinator';
import {
  sourceFetchFailure,
  sourceFetchSuccess,
  type JobSource,
  type RawJob,
} from './types';

function job(source = 'test'): RawJob {
  return {
    title: 'Platform Engineer',
    company: 'Example AB',
    description: 'Build reliable systems',
    url: `https://example.com/${source}/job`,
    location: 'Stockholm',
    applyMethod: 'FORM',
    applyTarget: `https://example.com/${source}/job/apply`,
    source,
  };
}

function gate(sourceId: string, cursor: string | null = '0'): SourceFetchGate {
  return {
    prepared: {
      sourceId,
      cursorStateId: `cursor-${sourceId}`,
      runId: `run-${sourceId}`,
      expectedCursor: cursor,
      probe: false,
    },
    result: null,
  };
}

describe('source collection cursor boundary', () => {
  it('commits the next cursor only after durable processing succeeds', async () => {
    const calls: string[] = [];
    const store: SourceFetchStore = {
      async prepare(sourceId) {
        calls.push('prepare');
        return gate(sourceId);
      },
      async recordFetchFailure() {
        calls.push('fetch-failed');
      },
      async commitSuccessfulFetches(attempts) {
        assert.equal(attempts[0]?.result.nextCursor, '10');
        calls.push('commit');
      },
      async recordProcessingFailure() {
        calls.push('processing-failed');
      },
    };
    const source: JobSource = {
      id: 'test',
      isEnabled: () => true,
      async fetch(request) {
        assert.equal(request.cursor, '0');
        calls.push('fetch');
        return sourceFetchSuccess([job()], '10', false);
      },
    };

    const result = await runSourceCollection({
      sources: [source],
      query: 'platform',
      limitPerSource: 10,
      store,
      async process(items) {
        assert.equal(items.length, 1);
        calls.push('process');
        return 'persisted';
      },
    });

    assert.equal(result.processed, 'persisted');
    assert.deepEqual(calls, ['prepare', 'fetch', 'process', 'commit']);
  });

  it('does not commit a cursor when downstream processing fails', async () => {
    let committed = false;
    let processingFailures = 0;
    const store: SourceFetchStore = {
      prepare: async (sourceId) => gate(sourceId),
      recordFetchFailure: async () => {},
      async commitSuccessfulFetches() {
        committed = true;
      },
      async recordProcessingFailure(attempts: CompletedSourceFetch[]) {
        assert.equal(attempts.length, 1);
        processingFailures += 1;
      },
    };
    const source: JobSource = {
      id: 'test',
      isEnabled: () => true,
      fetch: async () => sourceFetchSuccess([job()], '10', false),
    };

    await assert.rejects(
      runSourceCollection({
        sources: [source],
        query: 'platform',
        limitPerSource: 10,
        store,
        process: async () => { throw new Error('database unavailable'); },
      }),
      /database unavailable/,
    );
    assert.equal(committed, false);
    assert.equal(processingFailures, 1);
  });

  it('records source failures without advancing or blocking healthy sources', async () => {
    const failed: CompletedSourceFetch[] = [];
    const committed: CompletedSourceFetch[] = [];
    const store: SourceFetchStore = {
      prepare: async (sourceId) => gate(sourceId),
      async recordFetchFailure(attempt) {
        failed.push(attempt);
      },
      async commitSuccessfulFetches(attempts) {
        committed.push(...attempts);
      },
      recordProcessingFailure: async () => {},
    };
    const unavailable: JobSource = {
      id: 'down',
      isEnabled: () => true,
      fetch: async (request) => sourceFetchFailure(request.cursor, new TypeError('network down')),
    };
    const healthy: JobSource = {
      id: 'up',
      isEnabled: () => true,
      fetch: async () => sourceFetchSuccess([job('up')], '10', false),
    };

    const result = await runSourceCollection({
      sources: [unavailable, healthy],
      query: 'platform',
      limitPerSource: 10,
      store,
      process: async (items) => items.length,
    });

    assert.equal(result.processed, 1);
    assert.equal(failed.length, 1);
    assert.equal(failed[0]?.prepared.sourceId, 'down');
    assert.equal(failed[0]?.result.nextCursor, '0');
    assert.equal(committed.length, 1);
    assert.equal(committed[0]?.prepared.sourceId, 'up');
  });

  it('fails a healthy response closed when its non-terminal cursor does not advance', async () => {
    const failures: CompletedSourceFetch[] = [];
    const store: SourceFetchStore = {
      prepare: async (sourceId) => gate(sourceId, 'same'),
      async recordFetchFailure(attempt) {
        failures.push(attempt);
      },
      commitSuccessfulFetches: async () => {},
      recordProcessingFailure: async () => {},
    };
    const source: JobSource = {
      id: 'bad',
      isEnabled: () => true,
      fetch: async () => sourceFetchSuccess([job('bad')], 'same', false),
    };
    await runSourceCollection({
      sources: [source],
      query: 'platform',
      limitPerSource: 10,
      store,
      process: async (items) => items.length,
    });
    assert.equal(failures[0]?.result.errorCode, 'INVALID_RESPONSE');
    assert.equal(failures[0]?.result.nextCursor, 'same');
  });
});
