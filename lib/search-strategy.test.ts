import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_PREFERENCES, parsePreferences, type Preferences } from './preferences';
import { buildDeterministicSearchPlan, evaluateSourceJob, sourceLevelFilter } from './search-strategy';

function preferences(patch: Partial<Preferences>): Preferences {
  return { ...DEFAULT_PREFERENCES, ...patch };
}

test('recovers role targets and exclusions from compiled profile when onboarding contains placeholders', () => {
  const plan = buildDeterministicSearchPlan(preferences({
    queries: ['Test'],
    current_role: 'Test',
    compiled_profile: [
      'Målroller:',
      '• Butikssäljare',
      '• Lagerarbetare',
      '',
      'Begränsningar / guardrails:',
      '• Ingen telefonförsäljning',
      'Söker gärna i Stockholm eller Göteborg.',
    ].join('\n'),
  }));

  assert.deepEqual(plan.roleFamilies.map((family) => family.role), ['butikssäljare', 'lagerarbetare']);
  assert.equal(plan.queries.some((query) => /test|telefonförsälj|mötesbok/i.test(query)), false);
  assert.equal(plan.queries.some((query) => query === 'butikssäljare stockholm'), true);
  assert.equal(plan.excludedTerms.includes('telefonförsäljare'), false);
});

test('does not hard-ban a category unless the user explicitly configured it', () => {
  const prefs = preferences({ queries: ['säljare'] });
  const plan = buildDeterministicSearchPlan(prefs);
  const job = {
    title: 'Telefonförsäljare - 100% provision',
    company: 'Example AB',
    description: 'Ren provision och kalla samtal.',
    url: 'https://example.test/job',
    location: 'Stockholm',
    applyMethod: 'FORM',
    applyTarget: 'https://example.test/apply',
    source: 'platsbanken',
  } as const;

  assert.equal(evaluateSourceJob(prefs, plan, job, true).allow, true);

  const explicit = preferences({ queries: ['säljare'], exclude_keywords: ['telefonförsäljning'] });
  assert.equal(evaluateSourceJob(explicit, buildDeterministicSearchPlan(explicit), job, true).allow, false);
});

test('the real Fetch prefilter removes only unambiguous low-quality sales funnels before model spend', () => {
  const prefs = preferences({ queries: ['säljare'] });
  const allow = sourceLevelFilter(prefs);
  assert.equal(allow({
    title: 'Telefonförsäljare - 100% provision',
    company: 'Volymrekrytering AB',
    description: 'Ren provision och kalla samtal hela dagen.',
    url: 'https://example.test/phone',
    canonicalUrl: 'https://example.test/phone',
    location: 'Stockholm',
    applyMethod: 'FORM',
    applyTarget: 'https://example.test/apply',
    source: 'platsbanken',
  }), false);
  assert.equal(allow({
    title: 'Butikssäljare hemelektronik',
    company: 'Power',
    description: 'Konkret butiksroll med fast lön, kundrådgivning, tydliga arbetstider och utvecklingsmöjligheter.',
    url: 'https://example.test/retail',
    canonicalUrl: 'https://example.test/retail',
    location: 'Stockholm',
    applyMethod: 'FORM',
    applyTarget: 'https://example.test/apply',
    source: 'platsbanken',
  }), true);
});

test('legacy profiles never become autonomy-enabled by omission', () => {
  assert.equal(parsePreferences(JSON.stringify({ queries: ['säljare'] })).autonomy_enabled, false);
});
