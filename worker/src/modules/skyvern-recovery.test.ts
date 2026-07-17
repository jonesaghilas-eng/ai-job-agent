import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { selectSkyvernAttemptRun } from './skyvern.js';

describe('Skyvern uncertain-create recovery', () => {
  const attemptKey = 'a'.repeat(64);
  const exactTitle = `NEXUS_ATTEMPT_${attemptKey}`;

  it('selects the single exact attempt title', () => {
    const selected = selectSkyvernAttemptRun([
      { run_id: 'noise', status: 'running', title: `prefix-${exactTitle}` },
      { run_id: 'expected', status: 'completed', title: exactTitle },
    ], attemptKey);
    assert.equal(selected?.run_id, 'expected');
  });

  it('fails closed when the attempt is missing or duplicated', () => {
    assert.equal(selectSkyvernAttemptRun([], attemptKey), null);
    assert.equal(selectSkyvernAttemptRun([
      { run_id: 'one', status: 'running', title: exactTitle },
      { run_id: 'two', status: 'running', title: exactTitle },
    ], attemptKey), null);
  });
});
