import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { prisma } from './db';
import { runWithTenant } from './tenant';
import { upsertCandidateFact, upsertCandidateAnswer, verifiedCandidateSnapshot } from './profile-memory';
import { getProfile, createNode } from './profile';
import type { User } from '@prisma/client';

let tmp: string;

before(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'nexus-tenant-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  process.env.DATABASE_URL = `file:${dbPath}`;
  (globalThis as unknown as { prisma?: unknown }).prisma = undefined;

  execSync(`bash "${path.join(process.cwd(), 'mac-app', 'apply-local-migrations.sh')}"`, {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    stdio: 'pipe',
  });
});

after(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

async function createUser(name: string, email: string): Promise<User> {
  return prisma.user.create({
    data: { name, email, cv_text: `CV för ${name}` },
  });
}

test('two Google profiles never share candidate facts, answers or profile nodes', async () => {
  const userA = await createUser('Anna Andersson', 'anna@example.com');
  const userB = await createUser('Bertil Bengtsson', 'bertil@example.com');

  await runWithTenant(userA.id, async () => {
    await upsertCandidateFact({ userId: userA.id, key: 'city', value: 'Stockholm', source: 'profile_manual', verified: true });
    await upsertCandidateAnswer({ userId: userA.id, question: 'Körkort?', answer: 'Ja', source: 'profile_manual', verified: true });
    await createNode({ userId: userA.id, kind: 'skill', text: 'TypeScript', source: 'profile_manual' });
    await createNode({ userId: userA.id, kind: 'work', value: { employer: 'Acme', role: 'Utvecklare', years: '2020-2023' }, source: 'profile_manual' });
  });

  await runWithTenant(userB.id, async () => {
    await upsertCandidateFact({ userId: userB.id, key: 'city', value: 'Göteborg', source: 'profile_manual', verified: true });
  });

  // Tenant A sees only A's verified facts.
  const snapshotA = await runWithTenant(userA.id, () => verifiedCandidateSnapshot(userA.id));
  const factKeysA = snapshotA.filter((ref) => ref.sourceKind === 'VERIFIED_FACT').map((ref) => ref.canonicalKey);
  assert.deepEqual(factKeysA, ['city']);

  // Tenant B sees only B's verified facts.
  const snapshotB = await runWithTenant(userB.id, () => verifiedCandidateSnapshot(userB.id));
  const factKeysB = snapshotB.filter((ref) => ref.sourceKind === 'VERIFIED_FACT').map((ref) => ref.canonicalKey);
  assert.deepEqual(factKeysB, ['city']);

  // Raw queries are auto-scoped: B's city fact is B's value, not A's.
  const bFacts = await runWithTenant(userB.id, () => prisma.candidateFact.findMany({
    where: { key: 'city' },
  }));
  assert.strictEqual(bFacts.length, 1);
  assert.strictEqual(typeof bFacts[0].value, 'object');
  assert.strictEqual((bFacts[0].value as Record<string, string>).text, 'Göteborg');

  // Profile view for B contains B's own data, never A's nodes.
  const profileB = await runWithTenant(userB.id, () => getProfile(userB));
  assert.strictEqual(profileB.user.name, 'Bertil Bengtsson');
  const bSkillNames = profileB.skills.map((skill) => skill.name);
  assert.deepEqual(bSkillNames, []);
});

test('two profiles never share integration tokens, jobs or history', async () => {
  const userA = await createUser('Cecilia Carlsson', 'cecilia@example.com');
  const userB = await createUser('David Dahl', 'david@example.com');

  await runWithTenant(userA.id, async () => {
    await prisma.integrationConnection.create({
      data: {
        user_id: userA.id,
        kind: 'GMAIL',
        provider: 'google',
        external_sub: 'google-sub-a',
        status: 'HEALTHY',
        scopes: 'https://www.googleapis.com/auth/gmail.readonly',
        keychain_ref: 'gmail:profile-a:google-sub-a',
      },
    });
    await prisma.job.create({
      data: {
        user_id: userA.id,
        title: 'A:s drömjobb',
        company: 'Acme',
        description: 'Beskrivning',
        url: 'https://example.com/a',
        source: 'test',
        status: 'SCORED',
      },
    });
    await prisma.jobEvent.create({
      data: {
        user_id: userA.id,
        job_key: 'job-a',
        type: 'OBSERVED',
        payload: { note: 'A-only event' },
        event_code: 'HISTORY_TEST',
      },
    });
  });

  // B cannot see A's Gmail token reference, jobs or history.
  const bConnections = await runWithTenant(userB.id, () => prisma.integrationConnection.findMany({ where: { kind: 'GMAIL' } }));
  assert.strictEqual(bConnections.length, 0);

  const bJobs = await runWithTenant(userB.id, () => prisma.job.findMany({ where: { title: 'A:s drömjobb' } }));
  assert.strictEqual(bJobs.length, 0);

  const bEvents = await runWithTenant(userB.id, () => prisma.jobEvent.findMany({ where: { event_code: 'HISTORY_TEST' } }));
  assert.strictEqual(bEvents.length, 0);

  // A keeps her own data.
  const aConnections = await runWithTenant(userA.id, () => prisma.integrationConnection.findMany({ where: { kind: 'GMAIL' } }));
  assert.strictEqual(aConnections.length, 1);
  assert.strictEqual(aConnections[0].keychain_ref, 'gmail:profile-a:google-sub-a');

  const aJobs = await runWithTenant(userA.id, () => prisma.job.findMany({ where: { title: 'A:s drömjobb' } }));
  assert.strictEqual(aJobs.length, 1);

  const aEvents = await runWithTenant(userA.id, () => prisma.jobEvent.findMany({ where: { event_code: 'HISTORY_TEST' } }));
  assert.strictEqual(aEvents.length, 1);
});

test('external identity Google subject is unique per Nexus profile', async () => {
  const userA = await createUser('Erik Eklund', 'erik@example.com');
  const userB = await createUser('Frida Fransson', 'frida@example.com');

  await runWithTenant(userA.id, () => prisma.externalIdentity.create({
    data: {
      user_id: userA.id,
      provider: 'google',
      sub: 'google-sub-shared',
      email: 'erik@example.com',
    },
  }));

  await assert.rejects(
    runWithTenant(userB.id, () => prisma.externalIdentity.create({
      data: {
        user_id: userB.id,
        provider: 'google',
        sub: 'google-sub-shared',
        email: 'frida@example.com',
      },
    })),
    /Unique constraint failed/,
  );
});
