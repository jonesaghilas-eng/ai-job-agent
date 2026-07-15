import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APPLY_PHASE_MAX_ATTEMPTS,
  nextApplyPhaseAttempt,
  normalizeApplyPhase,
} from './retry-policy';

test('normalizes worker phases to stable retry keys', () => {
  assert.equal(normalizeApplyPhase(' page load failed '), 'PAGE_LOAD_FAILED');
  assert.equal(normalizeApplyPhase(null), 'UNKNOWN_PHASE');
});

test('counts retries per phase and resets when progress reaches another phase', () => {
  assert.deepEqual(nextApplyPhaseAttempt('PAGE_LOAD_FAILED', 1, 'PAGE_LOAD_FAILED'), {
    phase: 'PAGE_LOAD_FAILED',
    count: 2,
    exhausted: false,
  });
  assert.deepEqual(nextApplyPhaseAttempt('PAGE_LOAD_FAILED', 2, 'SUBMIT_VALIDATION_RETRY'), {
    phase: 'SUBMIT_VALIDATION_RETRY',
    count: 1,
    exhausted: false,
  });
});

test('exhausts exactly at the third failure in one phase', () => {
  const result = nextApplyPhaseAttempt('NO_FORM_FOUND', APPLY_PHASE_MAX_ATTEMPTS - 1, 'NO_FORM_FOUND');
  assert.equal(result.exhausted, true);
  assert.equal(result.count, APPLY_PHASE_MAX_ATTEMPTS);
});
