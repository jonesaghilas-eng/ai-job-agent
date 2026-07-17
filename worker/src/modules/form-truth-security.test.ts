import assert from 'node:assert/strict';
import test from 'node:test';
import type { Page } from 'playwright';
import {
  aggressiveAutofillRequired,
  autonomousDomSweep,
  localBestEffortAnswers,
  mergeGroundedAnswers,
  missingRequiredBeforeDom,
} from './form-filler.js';
import type { QueueItem, RawField } from './types.js';

const item: QueueItem = {
  jobKey: 'job-1',
  applyUrl: 'https://jobs.example.test/apply',
  title: 'Test',
  company: 'Example',
  applyAccount: {
    name: 'Verifierad Person',
    email: 'verified@example.test',
    phone: null,
    password: null,
    autoCreate: false,
  },
  applyProfile: {
    email: 'verified@example.test',
  },
  autonomyPolicy: {
    version: 'nexus-autonomy-v1',
    enabled: true,
    paused: false,
    maxDailySubmits: 3,
    maxConcurrentBrowsers: 1,
    minScoreThreshold: 0.85,
    budgets: { dayUsd: 0.03, missionUsd: 0.01, visionUsd: 0.005 },
    engineOrder: ['playwright', 'stagehand', 'skyvern'],
    models: {
      text: 'deepseek/deepseek-v4-flash',
      vision: 'qwen/qwen3-vl-8b-instruct',
    },
    sourceAllowList: [],
    sourceBlockList: [],
    consents: {
      submit: '',
      email_send: '',
      portal_account_create: '',
      cv_upload: '',
      terms_accept: 'nexus-autonomy-v1',
    },
  },
};

test('local fallback never guesses sensitive, legal, terms or free-text answers', () => {
  const fields: RawField[] = [
    { name: 'salary', label: 'Löneanspråk', required: true },
    { name: 'authorization', label: 'Har du rätt att arbeta i Sverige?', options: ['Ja', 'Nej'], required: true },
    { name: 'language', label: 'Vilka språk talar du?', required: true },
    { name: 'terms', label: 'Jag accepterar villkoren', type: 'checkbox', required: true },
    { name: 'motivation', label: 'Varför vill du arbeta här?', type: 'textarea', required: true },
    { name: 'source', label: 'Var hittade du jobbet?', required: true },
    { name: 'employer_email', label: 'Employer email', type: 'email', required: true },
    { name: 'company_name', label: 'Company name', required: true },
  ];
  const answers = localBestEffortAnswers(item, fields);
  for (const answer of answers) {
    assert.equal(answer.value, '', `${answer.name} must remain empty`);
    assert.equal(answer.confident, false);
  }
});

test('required missing truth is detected before any DOM writer is called', () => {
  const fields: RawField[] = [
    { name: 'email', label: 'E-post', required: true },
    // Portal defaults are untrusted and cannot replace a verified fact.
    { name: 'work_auth', label: 'Arbetstillstånd', value: 'Ja', required: true },
    { name: 'optional_demographic', label: 'Demographic answer', value: 'Option A', required: false },
  ];
  const mapped = [
    { name: 'email', value: 'verified@example.test', confident: true, reason: 'verified_candidate_value' },
    { name: 'work_auth', value: '', confident: false, reason: 'verified_work_authorization_fact_required' },
    { name: 'optional_demographic', value: '', confident: false, reason: 'verified_demographic_answer_required' },
  ];
  const merged = mergeGroundedAnswers(mapped, localBestEffortAnswers(item, fields));
  const missing = missingRequiredBeforeDom(fields, merged);
  assert.deepEqual(missing.map((field) => field.name), ['work_auth', 'optional_demographic']);
  assert.ok(missing.every((field) => field.reason === 'untrusted_prefilled_value_requires_verified_answer'));
});

test('aggressive autofill compatibility path is a fail-closed no-op', async () => {
  assert.deepEqual(await aggressiveAutofillRequired({} as Page), []);
  assert.equal(await autonomousDomSweep({} as Page, item), 0);
});
