import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { prisma } from './db';
import { runAsOperator, runWithTenant } from './tenant';
import { getProfile, getApplyProfile, getProfileByUserId, setPersonal, setContact, setEducation, setWork, setSkills, setLanguages, setCoverLetters, setAnswers, nodeText, scoreRelevance } from './profile';
import {
  canonicalFactKey,
  externalModelCandidateSnapshot,
  syncCandidateMemory,
  upsertCandidateAnswer,
  upsertCandidateFact,
  verifiedApplicationProfile,
  verifiedCandidateSnapshot,
} from './profile-memory';
import { mapVerifiedFormAnswers } from './forms';
import { answerWaitpoint } from './apply/answer-waitpoint';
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

test('canonical fact keys do not collapse internal ids or partial field names', () => {
  assert.equal(canonicalFactKey('education_node-123'), 'education_node-123');
  assert.equal(canonicalFactKey('work_authorization'), 'work_authorization');
  assert.equal(canonicalFactKey('Username'), 'username');
  assert.equal(canonicalFactKey('Your email address'), 'email');
});

test('verified candidate facts and answers keep immutable revision history', async () => {
  const candidate = await prisma.user.create({
    data: { name: 'Revision History', email: 'history@example.com', cv_text: '' },
  });
  await runWithTenant(candidate.id, async () => {
    const fact = await upsertCandidateFact({
      userId: candidate.id,
      key: 'city',
      value: 'Stockholm',
      source: 'profile_manual',
      verified: true,
    });
    const answer = await upsertCandidateAnswer({
      userId: candidate.id,
      question: 'Kan du arbeta kvällar?',
      answer: 'Ja',
      source: 'profile_manual',
      verified: true,
    });
    await upsertCandidateFact({
      userId: candidate.id,
      key: 'city',
      value: 'Uppsala',
      source: 'profile_manual',
      verified: true,
    });

    const factRevisions = await prisma.candidateFactRevision.findMany({
      where: { user_id: candidate.id, fact_id: fact.id },
      orderBy: { revision: 'asc' },
    });
    const answerRevisions = await prisma.candidateAnswerRevision.findMany({
      where: { user_id: candidate.id, answer_id: answer.id },
      orderBy: { revision: 'asc' },
    });
    assert.deepEqual(factRevisions.map((entry) => [entry.revision, entry.status]), [
      [1, 'SUPERSEDED'],
      [2, 'VERIFIED'],
    ]);
    assert.ok(factRevisions[0]?.valid_to);
    assert.deepEqual(answerRevisions.map((entry) => [entry.revision, entry.status]), [[1, 'VERIFIED']]);

    const snapshot = await verifiedCandidateSnapshot(candidate.id);
    const city = snapshot.find((entry) => entry.canonicalKey === 'city');
    const evening = snapshot.find((entry) => entry.canonicalKey === answer.key);
    assert.equal(city?.value, 'Uppsala');
    assert.equal(city?.sourceId, factRevisions[1]?.id);
    assert.equal(evening?.sourceId, answerRevisions[0]?.id);
  });
});

test('a stale task waitpoint cannot promote an answer to verified truth', async () => {
  const waitpoint = await runWithTenant(user.id, async () => await prisma.waitpoint.create({
    data: {
      user_id: user.id,
      job_key: 'stale-job',
      kind: 'ANSWER_QUESTION',
      status: 'EXPIRED',
      prompt: { taskId: 'old-task', attemptCount: 1 },
      expires_at: new Date(Date.now() - 1_000),
    },
  }));
  const result = await runWithTenant(user.id, async () => await answerWaitpoint(user.id, waitpoint.id, [{
    label: 'Stale unique legal answer',
    value: 'Ja',
  }]));
  assert.equal(result.ok, false);
  assert.equal(await runWithTenant(user.id, async () => await prisma.candidateAnswer.count({
    where: { user_id: user.id, canonical_question: 'Stale unique legal answer' },
  })), 0);
});

test('answering a bound waitpoint atomically persists truth and requeues only its exact task', async () => {
  const fixture = await runWithTenant(user.id, async () => {
    const job = await prisma.job.create({
      data: {
        user_id: user.id,
        title: 'Atomic waitpoint fixture',
        company: 'Fixture AB',
        description: 'Test',
        url: 'https://example.test/jobs/atomic-waitpoint',
        status: 'FAILED',
      },
    });
    const run = await prisma.applyRun.create({
      data: { user_id: user.id, status: 'PAUSED', total: 1, blocked_count: 1 },
    });
    const task = await prisma.applyTask.create({
      data: {
        user_id: user.id,
        apply_run_id: run.id,
        job_id: job.id,
        status: 'BLOCKED_HUMAN',
        phase: 'WAITING_FOR_ANSWER',
        attempt_count: 2,
        cancel_epoch: 7,
        worker_id: 'old-worker',
        lease_until: new Date(Date.now() + 60_000),
      },
    });
    const waitpoint = await prisma.waitpoint.create({
      data: {
        user_id: user.id,
        job_key: job.id,
        kind: 'ANSWER_QUESTION',
        status: 'OPEN',
        prompt: {
          taskId: task.id,
          attemptCount: 2,
          cancelEpoch: 7,
          attemptKey: `${task.id}:2:7`,
        },
        expires_at: new Date(Date.now() + 60_000),
      },
    });
    return { job, run, task, waitpoint };
  });

  const result = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    fixture.waitpoint.id,
    [{ label: 'Atomic unique availability answer', value: '2027-01-15' }],
  ));
  assert.deepEqual(
    { ok: result.ok, saved: result.saved, requeued: result.requeued },
    { ok: true, saved: 1, requeued: 1 },
  );

  await runWithTenant(user.id, async () => {
    const [task, waitpoint, answer, job] = await Promise.all([
      prisma.applyTask.findUniqueOrThrow({ where: { id: fixture.task.id } }),
      prisma.waitpoint.findUniqueOrThrow({ where: { id: fixture.waitpoint.id } }),
      prisma.candidateAnswer.findFirst({
        where: {
          user_id: user.id,
          canonical_question: 'Atomic unique availability answer',
          verified: true,
        },
      }),
      prisma.job.findUniqueOrThrow({ where: { id: fixture.job.id } }),
    ]);
    assert.equal(task.status, 'QUEUED');
    assert.equal(task.attempt_count, 0);
    assert.equal(task.worker_id, null);
    assert.equal(task.lease_until, null);
    assert.equal(waitpoint.status, 'RESOLVED');
    assert.ok(answer);
    assert.equal(job.status, 'APPROVED');
  });
});

test('a live waitpoint with a stale cancel epoch stays open and cannot promote truth', async () => {
  const fixture = await runWithTenant(user.id, async () => {
    const job = await prisma.job.create({
      data: {
        user_id: user.id,
        title: 'Stale fence fixture',
        company: 'Fixture AB',
        description: 'Test',
        url: 'https://example.test/jobs/stale-fence-waitpoint',
        status: 'FAILED',
      },
    });
    const run = await prisma.applyRun.create({
      data: { user_id: user.id, status: 'PAUSED', total: 1, blocked_count: 1 },
    });
    const task = await prisma.applyTask.create({
      data: {
        user_id: user.id,
        apply_run_id: run.id,
        job_id: job.id,
        status: 'BLOCKED_HUMAN',
        attempt_count: 3,
        cancel_epoch: 9,
      },
    });
    const waitpoint = await prisma.waitpoint.create({
      data: {
        user_id: user.id,
        job_key: job.id,
        kind: 'ANSWER_QUESTION',
        status: 'OPEN',
        prompt: {
          taskId: task.id,
          attemptCount: 3,
          cancelEpoch: 8,
          attemptKey: `${task.id}:3:8`,
        },
        expires_at: new Date(Date.now() + 60_000),
      },
    });
    return { task, waitpoint };
  });

  const result = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    fixture.waitpoint.id,
    [{ label: 'Stale fenced legal answer', value: 'Ja' }],
  ));
  assert.equal(result.ok, false);

  await runWithTenant(user.id, async () => {
    const [task, waitpoint, answerCount] = await Promise.all([
      prisma.applyTask.findUniqueOrThrow({ where: { id: fixture.task.id } }),
      prisma.waitpoint.findUniqueOrThrow({ where: { id: fixture.waitpoint.id } }),
      prisma.candidateAnswer.count({
        where: { user_id: user.id, canonical_question: 'Stale fenced legal answer' },
      }),
    ]);
    assert.equal(task.status, 'BLOCKED_HUMAN');
    assert.equal(waitpoint.status, 'OPEN');
    assert.equal(answerCount, 0);
  });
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

test('getProfile projects verified facts and legacy onboarding notes without promoting proposals', async () => {
  const candidate = await prisma.user.create({
    data: { name: 'Profile Projection', email: 'projection@example.com', cv_text: '' },
  });
  await runWithTenant(candidate.id, async () => {
    await upsertCandidateFact({ userId: candidate.id, key: 'city', value: 'Stockholm', source: 'onboarding_manual', verified: true });
    await upsertCandidateFact({ userId: candidate.id, key: 'skills', value: 'Försäljning, CRM', source: 'onboarding_manual', verified: true });
    await upsertCandidateFact({ userId: candidate.id, key: 'salary_expectation', value: '35 000 kr', source: 'profile_proposal', verified: false });
    await prisma.profileNode.createMany({
      data: [
        { user_id: candidate.id, kind: 'preference', key: 'Desired roles', value: { text: 'Account Manager' }, source: 'onboarding' },
        { user_id: candidate.id, kind: 'fact', key: 'Current role', value: { text: 'Säljare' }, source: 'onboarding' },
      ],
    });

    const profile = await getProfile(candidate);
    assert.equal(profile.personal.city, 'Stockholm');
    assert.deepEqual(profile.skills.map((skill) => skill.name), ['Försäljning', 'CRM']);
    assert.ok(profile.facts?.some((fact) => fact.key === 'city' && fact.origin === 'VERIFIED_FACT'));
    assert.ok(profile.facts?.some((fact) => fact.key === 'Desired roles' && fact.origin === 'ONBOARDING_NOTE'));
    assert.ok(!profile.facts?.some((fact) => fact.key === 'salary_expectation'));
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

test('only verified canonical facts reach form filling and external document prompts', async () => {
  const candidate = await prisma.user.create({
    data: {
      name: 'Verifierad Person',
      email: 'verified@example.com',
      cv_text: 'RAW CV SENTINEL MUST NOT BECOME APPLICATION TRUTH',
    },
  });
  await runWithTenant(candidate.id, async () => {
    await upsertCandidateFact({
      userId: candidate.id,
      key: 'name',
      value: candidate.name,
      source: 'local_identity',
      verified: true,
    });
    await upsertCandidateFact({
      userId: candidate.id,
      key: 'email',
      value: candidate.email,
      source: 'local_identity',
      verified: true,
    });
    await upsertCandidateFact({
      userId: candidate.id,
      key: 'skills',
      value: 'TypeScript',
      source: 'profile_manual',
      verified: true,
    });
    await upsertCandidateFact({
      userId: candidate.id,
      key: 'work_authorization',
      value: 'Ja',
      source: 'profile_manual',
      verified: true,
    });
    const extracted = await upsertCandidateFact({
      userId: candidate.id,
      key: 'salary_expectation',
      value: '75 000 kr',
      source: 'cv_import',
      verified: true,
    });
    assert.equal(extracted.verified, false, 'CV extraction cannot self-promote to verified');
    await upsertCandidateAnswer({
      userId: candidate.id,
      question: 'Har du genomgått bakgrundskontroll?',
      answer: 'Ja',
      source: 'model_suggestion',
      verified: true,
    });

    const profile = await verifiedApplicationProfile(candidate.id);
    assert.equal(profile.skills, 'TypeScript');
    assert.equal(profile.salary_expectation, undefined);

    const mapped = await mapVerifiedFormAnswers({
      userId: candidate.id,
      fields: [
        { name: 'auth', label: 'Har du rätt att arbeta i Sverige?', type: 'select', options: ['Välj', 'Ja', 'Nej'], required: true },
        { name: 'salary', label: 'Löneanspråk', required: true },
        { name: 'background', label: 'Godkänner du bakgrundskontroll?', required: true },
        { name: 'terms', label: 'Jag accepterar villkoren', type: 'checkbox', required: true },
        { name: 'username', label: 'Username', required: true },
        { name: 'employer_email', label: 'Employer email', required: true },
        { name: 'cover_letter', label: 'Personligt brev', type: 'textarea', required: true },
      ],
      groundedCoverLetter: {
        id: 'application-grounded',
        text: 'Verifierat och faktagrundat brev',
      },
    });
    const byName = new Map(mapped.answers.map((answer) => [answer.name, answer]));
    assert.equal(byName.get('auth')?.value, 'Ja');
    assert.equal(byName.get('salary')?.value, '');
    assert.match(byName.get('salary')?.reason ?? '', /verified_.*required/);
    assert.equal(byName.get('background')?.value, '');
    assert.equal(byName.get('terms')?.reason, 'terms_accept_grant_required');
    assert.equal(byName.get('username')?.value, '');
    assert.equal(byName.get('employer_email')?.value, '');
    assert.equal(byName.get('employer_email')?.reason, 'verified_third_party_contact_fact_required');
    assert.equal(byName.get('cover_letter')?.value, 'Verifierat och faktagrundat brev');
    assert.equal(byName.get('cover_letter')?.sourceKind, 'GROUNDED_DOCUMENT');

    const external = await externalModelCandidateSnapshot(candidate.id);
    assert.deepEqual(external.map((entry) => entry.canonicalKey), ['skills']);
    assert.ok(!JSON.stringify(external).includes('RAW CV SENTINEL'));
    assert.ok(!JSON.stringify(external).includes('verified@example.com'));
  });
});

test('removing a manual profile fact or answer revokes its canonical truth', async () => {
  const candidate = await prisma.user.create({
    data: {
      name: 'Revocation Test',
      email: 'revocation@example.com',
      cv_text: '',
    },
  });
  await runWithTenant(candidate.id, async () => {
    const [contact, answer] = await Promise.all([
      prisma.profileNode.create({
        data: {
          user_id: candidate.id,
          kind: 'contact',
          key: 'contact',
          source: 'manual',
          value: { city: 'Uppsala' },
        },
      }),
      prisma.profileNode.create({
        data: {
          user_id: candidate.id,
          kind: 'answer',
          key: 'Kan du börja omgående?',
          source: 'manual',
          value: { text: 'Ja' },
        },
      }),
    ]);
    await syncCandidateMemory(candidate);
    assert.equal(await prisma.candidateFact.count({
      where: { user_id: candidate.id, key: 'city', verified: true },
    }), 1);
    assert.equal(await prisma.candidateAnswer.count({
      where: { user_id: candidate.id, canonical_question: 'Kan du börja omgående?', verified: true },
    }), 1);

    await prisma.profileNode.deleteMany({ where: { id: { in: [contact.id, answer.id] } } });
    await syncCandidateMemory(candidate);
    const [fact, savedAnswer] = await Promise.all([
      prisma.candidateFact.findUniqueOrThrow({
        where: { user_id_key: { user_id: candidate.id, key: 'city' } },
      }),
      prisma.candidateAnswer.findFirstOrThrow({
        where: { user_id: candidate.id, canonical_question: 'Kan du börja omgående?' },
      }),
    ]);
    assert.equal(fact.verified, false);
    assert.equal(fact.source, 'profile_manual_revoked');
    assert.equal(savedAnswer.verified, false);
    assert.equal(savedAnswer.source, 'profile_manual_revoked');
    const [factRevisions, answerRevisions] = await Promise.all([
      prisma.candidateFactRevision.findMany({
        where: { user_id: candidate.id, fact_id: fact.id },
        orderBy: { revision: 'asc' },
      }),
      prisma.candidateAnswerRevision.findMany({
        where: { user_id: candidate.id, answer_id: savedAnswer.id },
        orderBy: { revision: 'asc' },
      }),
    ]);
    assert.deepEqual(factRevisions.map((entry) => entry.status), ['SUPERSEDED', 'REVOKED']);
    assert.deepEqual(answerRevisions.map((entry) => entry.status), ['SUPERSEDED', 'REVOKED']);
    assert.equal((await verifiedCandidateSnapshot(candidate.id)).some((entry) => (
      entry.canonicalKey === 'city' || entry.canonicalKey === savedAnswer.key
    )), false);
  });
});

after(async () => {
  await prisma.$disconnect?.().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
});
