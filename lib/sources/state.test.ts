import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SOURCE_BREAKER_BASE_COOLDOWN_MS,
  circuitFailureTransition,
  circuitGateDecision,
  sourceCooldownMs,
  sourceQueryKey,
  type CircuitSnapshot,
} from './state';

const NOW = new Date('2026-07-15T12:00:00.000Z');

function closed(failures = 0): CircuitSnapshot {
  return {
    state: 'CLOSED',
    consecutiveFailures: failures,
    retryAt: null,
    probeLeaseUntil: null,
  };
}

describe('persistent source circuit policy', () => {
  it('opens after three failures, cools down, then permits one half-open probe', () => {
    let snapshot = closed();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const transition = circuitFailureTransition({
        snapshot,
        probe: false,
        result: { retryAt: null },
        now: NOW,
      });
      snapshot = {
        state: transition.state,
        consecutiveFailures: transition.consecutiveFailures,
        retryAt: transition.retryAt,
        probeLeaseUntil: null,
      };
    }
    assert.equal(snapshot.state, 'OPEN');
    assert.equal(snapshot.consecutiveFailures, 3);
    assert.equal(snapshot.retryAt?.getTime(), NOW.getTime() + SOURCE_BREAKER_BASE_COOLDOWN_MS);
    assert.equal(circuitGateDecision(snapshot, NOW).action, 'DENY');
    assert.deepEqual(
      circuitGateDecision(snapshot, new Date(snapshot.retryAt!.getTime() + 1)),
      { action: 'PROBE', probe: true },
    );
  });

  it('keeps concurrent callers out while a half-open probe lease is live', () => {
    const liveProbe: CircuitSnapshot = {
      state: 'HALF_OPEN',
      consecutiveFailures: 3,
      retryAt: NOW,
      probeLeaseUntil: new Date(NOW.getTime() + 30_000),
    };
    const denied = circuitGateDecision(liveProbe, NOW);
    assert.equal(denied.action, 'DENY');
    if (denied.action === 'DENY') assert.equal(denied.errorCode, 'CIRCUIT_HALF_OPEN_BUSY');
    assert.equal(circuitGateDecision(liveProbe, new Date(NOW.getTime() + 30_001)).action, 'PROBE');
  });

  it('reopens immediately after a failed half-open probe and honors provider retry-at', () => {
    const providerRetryAt = new Date(NOW.getTime() + 15 * 60_000).toISOString();
    const transition = circuitFailureTransition({
      snapshot: {
        state: 'HALF_OPEN',
        consecutiveFailures: 3,
        retryAt: NOW,
        probeLeaseUntil: new Date(NOW.getTime() + 30_000),
      },
      probe: true,
      result: { retryAt: providerRetryAt },
      now: NOW,
    });
    assert.equal(transition.state, 'OPEN');
    assert.equal(transition.consecutiveFailures, 4);
    assert.equal(transition.retryAt?.toISOString(), providerRetryAt);
  });

  it('caps exponential cooldown and normalizes query keys', () => {
    assert.ok(sourceCooldownMs(100) <= 30 * 60_000);
    assert.equal(sourceQueryKey('  Platform   Engineer '), sourceQueryKey('platform engineer'));
    assert.notEqual(sourceQueryKey('platform engineer'), sourceQueryKey('product designer'));
  });
});
