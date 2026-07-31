import test from 'node:test';
import assert from 'node:assert/strict';
import { inProfileQuietHours } from './profile-schedule';

test('profile quiet hours use Stockholm time across midnight', () => {
  assert.equal(inProfileQuietHours('23-7', new Date('2026-01-15T22:30:00Z')), true);
  assert.equal(inProfileQuietHours('23-7', new Date('2026-01-15T12:00:00Z')), false);
});

test('profile quiet hours follow Stockholm daylight saving time', () => {
  // 21:30 UTC is 23:30 CEST in July.
  assert.equal(inProfileQuietHours('23-7', new Date('2026-07-15T21:30:00Z')), true);
});

test('invalid or empty quiet-hour windows mean 24/7 availability', () => {
  assert.equal(inProfileQuietHours('', new Date()), false);
  assert.equal(inProfileQuietHours('always', new Date()), false);
});
