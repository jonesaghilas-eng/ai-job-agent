import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { prisma } from './db';
import { runAsOperator, runWithTenant } from './tenant';
import { getProfile, getApplyProfile, getProfileByUserId, setPersonal, setContact, setEducation, setWork, setSkills, setLanguages, setCoverLetters, setAnswers, nodeText, scoreRelevance } from './profile';
import { upsertCandidateAnswer, upsertCandidateFact } from './profile-memory';
import type { User } from '@prisma/client';

let user: User;
let tmp: string;

before(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'nexus-profile-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  process.env.DATABASE_URL = `file:${dbPath}`;
  (globalThis as unknown as { prisma?: unknown }).prisma = undefined;

  execSync(`bash "${path.join(process.cwd(), 'mac-app', 'apply-local-migrations.sh')}"`, {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    stdio: 'pipe',
  });

  user = await prisma.user.create({
    data: { name: 'Anna Andersson', email: 'anna@example.com', cv_text: 'Erfaren utvecklare' },
  });
});

test('nodeText extracts text from structured and legacy value objects', () => {
  assert.strictEqual(nodeText({ kind: 'work', key: 'work', value: { role: 'Utvecklare', employer: 'Acme', years: '2020-2023' } }), 'work — Utvecklare — Acme — 2020-2023');
  assert.strictEqual(nodeText({ kind: 'answer', key: 'Vad söker du?', value: { text: 'Nya utmaningar' } }), 'Vad söker du? — Nya utmaningar');
  assert.strictEqual(nodeText({ kind: 'experience', key: null, value: { text: 'Projektledare' } }), 'Projektledare');
});

test('scoreRelevance returns 0..1 based on lexical overlap', () => {
  assert.strictEqual(scoreRelevance('', 'java typescript'), 0);
  assert.strictEqual(scoreRelevance('java typescript', ''), 0);
  assert.ok(scoreRelevance('java utvecklare', 'söker java-utvecklare') > 0);
});

test('getProfile and getApplyProfile read from ProfileNode and User', async () => {
  await runWithTenant(user.id, async () => {
    await setPersonal(user.id, {
      address: 'Storgatan 1',
      city: 'Göteborg',
      postal_code: '411 01',
      country: 'Sverige',
      date_of_birth: '1990-01-01',
      personal_number: '900101-1234',
      citizenship: 'Svensk',
    });
    await setContact(user.id, { phone: '+46 70 123 45 67', linkedin: 'https://linkedin.com/in/anna' });
    await setEducation(user.id, [
      { school: 'Chalmers', degree: 'Civilingenjör', graduation_year: '2015', level: 'Högskola' },
    ]);
    await setWork(user.id, [
      { employer: 'Acme', role: 'Utvecklare', years: '2020-2023', description: 'Byggde system' },
    ]);
    await setSkills(user.id, [{ name: 'TypeScript' }, { name: 'React' }]);
    await setLanguages(user.id, [{ name: 'Svenska' }, { name: 'Engelska' }]);
    await setCoverLetters(user.id, [{ title: 'Generiskt brev', text: 'Jag söker rollen...' }]);
    await setAnswers(user.id, [{ question: 'Körkort', answer: 'B' }]);

    const profile = await getProfile(user);
    assert.strictEqual(profile.personal.city, 'Göteborg');
    assert.strictEqual(profile.contact.phone, '+46 70 123 45 67');
    assert.strictEqual(profile.education[0].school, 'Chalmers');
    assert.strictEqual(profile.work[0].employer, 'Acme');
    assert.strictEqual(profile.skills.length, 2);
    assert.strictEqual(profile.languages.length, 2);
    assert.strictEqual(profile.coverLetters.length, 1);
    assert.strictEqual(profile.answers.length, 1);

    const apply = await getApplyProfile(user);
    assert.strictEqual(apply.name, 'Anna Andersson');
    assert.strictEqual(apply.email, 'anna@example.com');
    assert.strictEqual(apply.city, 'Göteborg');
    assert.strictEqual(apply.phone, '+46 70 123 45 67');
    assert.strictEqual(apply.linkedin, 'https://linkedin.com/in/anna');
    assert.strictEqual(apply.school, 'Chalmers');
    assert.strictEqual(apply.degree, 'Civilingenjör');
    assert.strictEqual(apply.employer, 'Acme');
    assert.strictEqual(apply.skills, 'TypeScript, React');
    assert.strictEqual(apply.languages, 'Svenska, Engelska');
    assert.ok(apply.korkort || apply['Körkort']);
  });
});

test('getProfileByUserId throws for missing user', async () => {
  await assert.rejects(getProfileByUserId('nonexistent-user'));
});

test('getApplyProfile never mixes canonical memory between users in operator mode', async () => {
  const other = await prisma.user.create({
    data: { name: 'Bertil Berg', email: 'bertil@example.com', cv_text: 'Säljare' },
  });
  await runWithTenant(user.id, async () => {
    await upsertCandidateFact({
      userId: user.id,
      key: 'city',
      value: 'Göteborg',
      source: 'test',
      verified: true,
    });
    await upsertCandidateAnswer({
      userId: user.id,
      question: 'Kan du arbeta helger?',
      answer: 'Ja, enligt överenskommelse',
      aliases: ['Helgarbete'],
      source: 'test',
      verified: true,
    });
  });
  await runWithTenant(other.id, async () => {
    await upsertCandidateFact({
      userId: other.id,
      key: 'phone',
      value: '+46 70 999 99 99',
      source: 'test',
      verified: true,
    });
    await upsertCandidateAnswer({
      userId: other.id,
      question: 'Har du truckkort?',
      answer: 'Ja',
      source: 'test',
      verified: true,
    });
  });

  const apply = await runAsOperator(() => getApplyProfile(user));
  assert.strictEqual(apply.city, 'Göteborg');
  assert.strictEqual(apply.kan_du_arbeta_helger, 'Ja, enligt överenskommelse');
  assert.strictEqual(apply.helgarbete, 'Ja, enligt överenskommelse');
  assert.strictEqual(apply.phone, '+46 70 123 45 67');
  assert.strictEqual(apply.har_du_truckkort, undefined);
});

after(async () => {
  await prisma.$disconnect?.().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
});
