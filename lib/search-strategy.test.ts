import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_PREFERENCES, type Preferences } from './preferences';
import { buildDeterministicSearchPlan, evaluateSourceJob } from './search-strategy';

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
