import { test } from 'node:test';
import assert from 'node:assert';
import { getProfileCompleteness } from './profile-completeness';
import type { Profile } from './profile';

const baseProfile: Profile = {
  user: { id: 'u1', name: 'Anna', email: 'anna@example.com', cv_text: 'Erfaren utvecklare med fokus på TypeScript och React.', cv_filename: null, cv_mime: null, cv_file: null },
  personal: { name: 'Anna', address: 'Storgatan 1', city: 'Göteborg', postal_code: '411 01', country: 'Sverige', date_of_birth: '1990-01-01', personal_number: '900101-1234', citizenship: 'Svensk' },
  contact: { email: 'anna@example.com', phone: '+46 70 123 45 67', linkedin: 'https://linkedin.com/in/anna', github: 'https://github.com/anna', portfolio: 'https://anna.dev' },
  education: [{ school: 'Chalmers', degree: 'Civilingenjör', graduation_year: '2015', level: 'Högskola' }],
  work: [{ employer: 'Acme', role: 'Utvecklare', years: '2020-2023', description: 'Byggde system' }, { employer: 'Beta', role: 'Tech lead', years: '2015-2020', description: 'Ledde team' }],
  skills: [{ name: 'TypeScript' }, { name: 'React' }, { name: 'Node.js' }],
  languages: [{ name: 'Svenska' }, { name: 'Engelska' }],
  documents: [{ id: 'd1', name: 'CV', filename: 'CV.pdf', mime: 'application/pdf', file: 'aGVsbG8=', type: 'cv' }],
  coverLetters: [{ id: 'c1', title: 'Generiskt', text: 'Jag söker rollen...' }],
  answers: [{ question: 'Körkort', answer: 'B' }],
};

test('complete profile scores high and has no missing fields', () => {
  const report = getProfileCompleteness(baseProfile);
  assert.strictEqual(report.missing.length, 0);
  assert.ok(report.requiredScore >= 80, `requiredScore should be high, got ${report.requiredScore}`);
  assert.ok(report.atsScore >= 80, `atsScore should be high, got ${report.atsScore}`);
  assert.strictEqual(report.documentValidation.length, 1);
  assert.strictEqual(report.documentValidation[0].valid, true);
});

test('empty profile reports missing required fields and low ATS score', () => {
  const empty: Profile = {
    user: { id: 'u1', name: '', email: null, cv_text: '', cv_filename: null, cv_mime: null, cv_file: null },
    personal: {},
    contact: {},
    education: [],
    work: [],
    skills: [],
    languages: [],
    documents: [],
    coverLetters: [],
    answers: [],
  };
  const report = getProfileCompleteness(empty);
  assert.ok(report.missing.length > 0);
  assert.ok(report.requiredScore < 30, `requiredScore should be low, got ${report.requiredScore}`);
  assert.ok(report.atsScore < 30, `atsScore should be low, got ${report.atsScore}`);
  assert.ok(report.atsNotes.some((n) => n.includes('CV')));
});

test('invalid documents are flagged', () => {
  const badDoc: Profile = {
    ...baseProfile,
    documents: [{ id: 'd2', name: '', filename: '', mime: '', file: '', type: 'other' }],
  };
  const report = getProfileCompleteness(badDoc);
  const doc = report.documentValidation.find((d) => d.name === 'document');
  assert.ok(doc);
  assert.strictEqual(doc?.valid, false);
});

test('optional fields are reported separately', () => {
  const noOptional: Profile = {
    ...baseProfile,
    contact: { ...baseProfile.contact, linkedin: '', github: '', portfolio: '' },
    coverLetters: [],
  };
  const report = getProfileCompleteness(noOptional);
  assert.ok(report.optionalScore < 100);
  const linkedin = report.optional.find((o) => o.field === 'linkedin');
  assert.ok(linkedin);
  assert.strictEqual(linkedin?.present, false);
});
