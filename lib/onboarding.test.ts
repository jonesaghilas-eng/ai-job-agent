import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRemoteMode, parseSalary } from './onboarding';

test('salary parsing uses the lower bound instead of concatenating a range', () => {
  assert.equal(parseSalary('45 000–55 000 SEK/mån'), 45_000);
  assert.equal(parseSalary('45–55k'), 45_000);
  assert.equal(parseSalary('45k–55k'), 45_000);
  assert.equal(parseSalary('saknar löneanspråk'), null);
});

test('remote preference maps to the stored enum', () => {
  assert.equal(parseRemoteMode('Hybrid, både distans och kontor'), 'hybrid');
  assert.equal(parseRemoteMode('Helst på distans'), 'remote');
  assert.equal(parseRemoteMode('På plats på kontoret'), 'onsite');
  assert.equal(parseRemoteMode('Ingen preferens'), 'any');
});
