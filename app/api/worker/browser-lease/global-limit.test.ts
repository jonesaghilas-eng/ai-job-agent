import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prisma } from '@/lib/db';
import { runAsOperator } from '@/lib/tenant';
import { POST } from './route';

const secret = 'browser-installation-limit-test-secret';
let directory = '';

function request(body: Record<string, unknown>): Request {
  return new Request('http://localhost:3210/api/worker/browser-lease', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
    body: JSON.stringify(body),
  });
}

before(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'nexus-browser-limit-'));
  process.env.DATABASE_URL = `file:${path.join(directory, 'nexus-v3.db')}`;
  process.env.WORKER_SECRET = secret;
  (globalThis as unknown as { prisma?: unknown }).prisma = undefined;
  execSync(`bash "${path.join(process.cwd(), 'mac-app', 'apply-local-migrations.sh')}"`, {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    stdio: 'pipe',
  });
});

after(async () => {
  await prisma.$disconnect();
  (globalThis as unknown as { prisma?: unknown }).prisma = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
});

async function activeTask(email: string) {
  return runAsOperator(async () => {
    const user = await prisma.user.create({ data: { name: email, email, cv_text: '' } });
    const job = await prisma.job.create({
      data: {
        user_id: user.id,
        title: 'Browser test',
        company: 'Nexus',
        description: 'Isolated lease test',
        url: `https://example.test/${user.id}`,
      },
    });
    const applyRun = await prisma.applyRun.create({ data: { user_id: user.id, status: 'RUNNING' } });
    const task = await prisma.applyTask.create({
      data: {
        user_id: user.id,
        apply_run_id: applyRun.id,
        job_id: job.id,
        status: 'BROWSER_RUNNING',
        lease_until: new Date(Date.now() + 10 * 60_000),
      },
    });
    return { user, task };
  });
}

test('only one active browser lease exists across installation profiles', async () => {
  const first = await activeTask(`browser-one-${Date.now()}@example.test`);
  const second = await activeTask(`browser-two-${Date.now()}@example.test`);
  const firstBody = {
    action: 'ACQUIRE',
    userId: first.user.id,
    profileKey: `${first.user.id}-stagehand`,
    ownerTaskId: first.task.id,
  };
  const secondBody = {
    action: 'ACQUIRE',
    userId: second.user.id,
    profileKey: `${second.user.id}-stagehand`,
    ownerTaskId: second.task.id,
  };

  const acquired = await POST(request(firstBody));
  assert.equal(acquired.status, 200);
  const lease = (await acquired.json() as { lease: { id: string; fenceToken: string; generation: number } }).lease;

  const blocked = await POST(request(secondBody));
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error, 'BROWSER_PROFILE_BUSY');
  const heldInstallationLease = await runAsOperator(() => prisma.browserLease.findUnique({
    where: { user_id_profile_key: { user_id: '__nexus_installation__', profile_key: '__primary_browser__' } },
  }));
  assert.equal(heldInstallationLease?.owner_task_id, first.task.id, JSON.stringify(heldInstallationLease));

  const released = await POST(request({
    ...firstBody,
    action: 'RELEASE',
    leaseId: lease.id,
    fenceToken: lease.fenceToken,
    generation: lease.generation,
  }));
  assert.equal(released.status, 200);
  const installationLease = await runAsOperator(() => prisma.browserLease.findUnique({
    where: { user_id_profile_key: { user_id: '__nexus_installation__', profile_key: '__primary_browser__' } },
  }));
  assert.equal(installationLease?.status, 'RELEASED', JSON.stringify(installationLease));

  const acquiredAfterRelease = await POST(request(secondBody));
  const acquiredAfterReleaseBody = await acquiredAfterRelease.json();
  assert.equal(acquiredAfterRelease.status, 200, JSON.stringify(acquiredAfterReleaseBody));
});
