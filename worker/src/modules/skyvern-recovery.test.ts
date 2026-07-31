import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { selectSkyvernAttemptRun, skyvernMemoryReady } from './skyvern.js';

describe('Skyvern uncertain-create recovery', () => {
  it('blocks Skyvern before process startup when free memory is below the safety floor', () => {
    assert.equal(skyvernMemoryReady((48 * 1024 * 1024) - 1), false);
    assert.equal(skyvernMemoryReady(4 * 1024 * 1024 * 1024), true);
  });

  it('accepts reclaimable macOS memory only above the emergency floor and healthy-pressure threshold', () => {
    const hardFloor = 48 * 1024 * 1024;
    if (process.platform === 'darwin') {
      assert.equal(skyvernMemoryReady(hardFloor - 1, 100), false);
      assert.equal(skyvernMemoryReady(hardFloor, 39), false);
      assert.equal(skyvernMemoryReady(hardFloor, 40), true);
    }
  });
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
