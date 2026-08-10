import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DATA_LIMITS,
  DataLimitError,
  assertJsonLimit,
  boundedAliases,
  boundedStringMap,
} from './data-limits';

describe('durable data limits', () => {
  it('bounds profile fields, keys and values deterministically', () => {
    const input = Object.fromEntries(Array.from(
      { length: DATA_LIMITS.applyProfileFields + 20 },
      (_, index) => [`key-${index}-${'x'.repeat(200)}`, ` value-${index}-${'y'.repeat(5_000)} `],
    ));
    const result = boundedStringMap(input);
    assert.equal(Object.keys(result).length, DATA_LIMITS.applyProfileFields);
    assert.ok(Object.keys(result).every((key) => key.length <= DATA_LIMITS.profileKeyChars));
    assert.ok(Object.values(result).every((value) => value.length <= DATA_LIMITS.profileValueChars));
  });

  it('deduplicates and bounds aliases', () => {
    const result = boundedAliases([' Stockholm ', 'stockholm', ...Array.from({ length: 50 }, (_, index) => `alias-${index}`)]);
    assert.equal(result[0], 'Stockholm');
    assert.equal(result.length, DATA_LIMITS.aliasesPerItem);
  });

  it('rejects JSON that exceeds the configured byte limit', () => {
    assert.throws(
      () => assertJsonLimit({ text: 'å'.repeat(100) }, 50, 'test value'),
      DataLimitError,
    );
  });
});
