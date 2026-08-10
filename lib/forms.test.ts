import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { prisma } from './db';
import { runAsOperator, runWithTenant } from './tenant';
import { mapVerifiedFormAnswers, isSensitiveOrLegalField, type FormField } from './forms';
import { upsertCandidateFact } from './profile-memory';
import type { User } from '@prisma/client';

let user: User;
let tmp: string;

before(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'nexus-forms-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  process.env.DATABASE_URL = `file:${dbPath}`;
  (globalThis as unknown as { prisma?: unknown }).prisma = undefined;

  execSync(`bash "${path.join(process.cwd(), 'mac-app', 'apply-local-migrations.sh')}"`, {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    stdio: 'pipe',
  });

  user = await runAsOperator(() => prisma.user.create({
    data: { name: 'Anna Andersson', email: 'anna@example.com' },
  }));

  await runWithTenant(user.id, () => upsertCandidateFact({
    userId: user.id,
    key: 'name',
    value: 'Anna Andersson',
    source: 'host_test',
    verified: true,
  }));
  await runWithTenant(user.id, () => upsertCandidateFact({
    userId: user.id,
    key: 'email',
    value: 'anna@example.com',
    source: 'host_test',
    verified: true,
  }));
});

after(async () => {
  await prisma.$disconnect().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
});

test('mapVerifiedFormAnswers', async () => {
  await test('refuses to infer a terms consent checkbox without a TERMS_ACCEPT grant', async () => {
    const fields: FormField[] = [
      { name: 'field_0', label: 'Jag godkänner villkoren', type: 'checkbox', required: true },
    ];
    const result = await runWithTenant(user.id, () => mapVerifiedFormAnswers({ userId: user.id, fields }));
    assert.equal(result.answers.length, 1);
    assert.equal(result.answers[0].value, '');
    assert.equal(result.answers[0].confident, false);
    assert.equal(result.answers[0].reason, 'terms_accept_grant_required');
  });

  await test('refuses to infer a terms consent radio without a TERMS_ACCEPT grant', async () => {
    const fields: FormField[] = [
      { name: 'field_0', label: 'Godkänner du vår integritetspolicy?', type: 'radio', options: ['Ja', 'Nej'], required: true },
    ];
    const result = await runWithTenant(user.id, () => mapVerifiedFormAnswers({ userId: user.id, fields }));
    assert.equal(result.answers.length, 1);
    assert.equal(result.answers[0].value, '');
    assert.equal(result.answers[0].confident, false);
    assert.equal(result.answers[0].reason, 'terms_accept_grant_required');
  });

  await test('does not guess a non-legal yes/no radio', async () => {
    const fields: FormField[] = [
      { name: 'field_0', label: 'Har du körkort?', type: 'radio', options: ['Ja', 'Nej'], required: true },
    ];
    const result = await runWithTenant(user.id, () => mapVerifiedFormAnswers({ userId: user.id, fields }));
    assert.equal(result.answers.length, 1);
    assert.equal(result.answers[0].value, '');
    assert.equal(result.answers[0].confident, false);
  });
});

test('isSensitiveOrLegalField', async () => {
  await test('marks sensitive and legal fields', () => {
    assert.equal(isSensitiveOrLegalField({ name: 'field_0', label: 'Date of birth' }), true);
    assert.equal(isSensitiveOrLegalField({ name: 'field_0', label: 'Salary expectation' }), true);
    assert.equal(isSensitiveOrLegalField({ name: 'field_0', label: 'Work permit' }), true);
  });

  await test('does not mark ordinary profile fields as sensitive', () => {
    assert.equal(isSensitiveOrLegalField({ name: 'firstName', label: 'First name' }), false);
    assert.equal(isSensitiveOrLegalField({ name: 'years', label: 'Years of experience' }), false);
  });
});
