import assert from 'node:assert/strict';
import test from 'node:test';
import { extractCvOnboardingProposal } from './cv-onboarding-proposals';

test('extracts explicitly structured Swedish CV sections as review drafts', () => {
  const proposal = extractCvOnboardingProposal([
    'ARBETSLIVSERFARENHET',
    'Butikssäljare | Power | 2022 – 2024',
    'Kundrådgivning och ansvar för lager.',
    '',
    'UTBILDNING',
    'Trollhättans vuxenutbildning | Försäljning och service | 2021',
    '',
    'KOMPETENSER',
    'Försäljning, kundrelationer; lager/logistik',
    '',
    'SPRÅK',
    'Svenska (modersmål), Engelska — flytande',
  ].join('\n'));

  assert.deepEqual(proposal.work, [{
    role: 'Butikssäljare', employer: 'Power', years: '2022 – 2024', description: 'Kundrådgivning och ansvar för lager.',
  }]);
  assert.deepEqual(proposal.education, [{
    school: 'Trollhättans vuxenutbildning', degree: 'Försäljning och service', graduation_year: '2021', level: '',
  }]);
  assert.deepEqual(proposal.skills, ['Försäljning', 'kundrelationer', 'lager/logistik']);
  assert.deepEqual(proposal.languages, [
    { name: 'Svenska', level: 'modersmål' },
    { name: 'Engelska', level: 'flytande' },
  ]);
});

test('does not manufacture structured experience when the CV lacks explicit rows', () => {
  const proposal = extractCvOnboardingProposal('Jag söker ett nytt jobb och är serviceinriktad.');
  assert.deepEqual(proposal, { work: [], education: [], skills: [], languages: [] });
});

test('ignores a date-only CV row instead of crashing or inventing an employer', () => {
  const proposal = extractCvOnboardingProposal('ARBETSLIVSERFARENHET\n2020 – 2024');
  assert.deepEqual(proposal.work, []);
});
