import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getAutonomyPolicy } from '../autonomy/policy';
import { selectEngine, prepareEngineDeadline, EngineNotAvailableError } from './engine-adapter';

describe('Engine adapter selection', () => {
  it('uses the reviewed Playwright-first order even when stored preferences try to reorder it', () => {
    const policy = getAutonomyPolicy({
      engine_order: ['stagehand', 'playwright', 'skyvern'],
    });
    const engine = selectEngine(policy, 'teamtailor', (name) => name === 'playwright' || name === 'stagehand');
    assert.equal(engine, 'playwright');
  });

  it('falls back to a later engine when the first is unavailable', () => {
    const policy = getAutonomyPolicy({
      engine_order: ['playwright', 'stagehand', 'skyvern'],
    });
    const engine = selectEngine(policy, 'workday', (name) => name === 'skyvern' || name === 'stagehand');
    assert.equal(engine, 'stagehand');
  });

  it('returns null when no engine is available', () => {
    const policy = getAutonomyPolicy({
      engine_order: ['playwright'],
    });
    const engine = selectEngine(policy, 'teamtailor', () => false);
    assert.equal(engine, null);
  });

  it('computes a deadline from the provided TTL', () => {
    const now = new Date('2026-07-15T12:00:00.000Z');
    const deadline = prepareEngineDeadline(now, 90_000);
    assert.equal(deadline.getTime() - now.getTime(), 90_000);
  });

  it('carries engine name and cause in the error', () => {
    const error = new EngineNotAvailableError('skyvern', 'vision budget exhausted');
    assert.equal(error.engine, 'skyvern');
    assert.equal(error.cause, 'vision budget exhausted');
    assert.ok(error.message.includes('skyvern'));
  });
});
