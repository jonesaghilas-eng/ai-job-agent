import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSourceCollectionComplete } from './service';
import type { SourceCollectionEntry } from '@/lib/sources';

function entry(overrides: Partial<SourceCollectionEntry['result']> = {}): SourceCollectionEntry {
  return {
    source: 'test-source',
    attempted: true,
    result: {
      items: [],
      nextCursor: null,
      exhausted: true,
      health: 'HEALTHY',
      errorCode: null,
      retryAt: null,
      ...overrides,
    },
  };
}

describe('fetch mission completion', () => {
  it('finishes when no enabled source exists or every source reaches a terminal cursor', () => {
    assert.equal(isSourceCollectionComplete([]), true);
    assert.equal(isSourceCollectionComplete([entry(), entry({ health: 'DEGRADED' })]), true);
  });

  it('keeps the mission open for a source failure or a non-terminal page', () => {
    assert.equal(isSourceCollectionComplete([entry({ exhausted: false, health: 'UNAVAILABLE', errorCode: 'NETWORK' })]), false);
    assert.equal(isSourceCollectionComplete([entry({ exhausted: false, nextCursor: 'next' })]), false);
  });
});
