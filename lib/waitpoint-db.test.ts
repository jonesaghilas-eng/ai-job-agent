import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { prisma } from './db';
import { runWithTenant } from './tenant';
import { answerWaitpoint } from './apply/answer-waitpoint';
import { openTaskBoundTransientAnswers, sealTransientAnswer } from './apply/transient-answer';
import { parsePreferences } from './preferences';
import { resolveWaitpointBoundToTask } from './waitpoint';
import type { User } from '@prisma/client';

let user: User;
let tmp: string;
let originalEncryptionKey: string | undefined;

before(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'nexus-waitpoint-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  process.env.DATABASE_URL = `file:${dbPath}`;
  (globalThis as unknown as { prisma?: unknown }).prisma = undefined;

  execSync(`bash "${path.join(process.cwd(), 'mac-app', 'apply-local-migrations.sh')}"`, {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    stdio: 'pipe',
  });

  originalEncryptionKey = process.env.APP_ENCRYPTION_KEY;
  if (!process.env.APP_ENCRYPTION_KEY) {
    process.env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
  }

  user = await prisma.user.create({
    data: { name: 'Waitpoint Test', email: 'waitpoint@example.test', cv_text: '' },
  });
});

after(() => {
  if (originalEncryptionKey === undefined) delete process.env.APP_ENCRYPTION_KEY;
  else process.env.APP_ENCRYPTION_KEY = originalEncryptionKey;
  rmSync(tmp, { recursive: true, force: true });
});

async function createBlockedTask(jobStatus: string | null = 'FAILED', taskStatus = 'BLOCKED_HUMAN') {
  return runWithTenant(user.id, async () => {
    const job = await prisma.job.create({
      data: {
        user_id: user.id,
        title: 'Waitpoint fixture',
        company: 'Fixture AB',
        description: 'Test',
        url: `https://example.test/jobs/waitpoint-${randomUUID()}`,
        status: jobStatus ?? 'FAILED',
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
        status: taskStatus,
        phase: 'WAITING_FOR_ANSWER',
        attempt_count: 2,
        cancel_epoch: 5,
      },
    });
    return { job, run, task };
  });
}

async function createAnswerWaitpoint(jobId: string, task: { id: string; attempt_count: number; cancel_epoch: number }, promptOverrides: Record<string, unknown> = {}) {
  const prompt = {
    taskId: task.id,
    attemptCount: task.attempt_count,
    cancelEpoch: task.cancel_epoch,
    attemptKey: `${task.id}:${task.attempt_count}:${task.cancel_epoch}`,
    ...promptOverrides,
  };
  return runWithTenant(user.id, async () => prisma.waitpoint.create({
    data: {
      user_id: user.id,
      job_key: jobId,
      kind: 'ANSWER_QUESTION',
      status: 'OPEN',
      prompt,
      expires_at: new Date(Date.now() + 60_000),
      reason_code: `test-${randomUUID()}`,
      scope_type: 'JOB',
      scope_key: jobId,
    },
  }));
}

test('transient answers are encrypted in the waitpoint and never promoted to verified memory', async () => {
  const { job, task } = await createBlockedTask();
  const waitpoint = await createAnswerWaitpoint(job.id, task);

  const result = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    waitpoint.id,
    [{ label: 'Verifieringskod', value: '846201' }],
  ));

  assert.equal(result.ok, true);

  await runWithTenant(user.id, async () => {
    const resolved = await prisma.waitpoint.findUniqueOrThrow({ where: { id: waitpoint.id } });
    assert.equal(resolved.status, 'RESOLVED');
    const resolution = resolved.resolution as Record<string, unknown>;
    const answers = Array.isArray(resolution.answers) ? resolution.answers as Record<string, unknown>[] : [];
    assert.equal(answers.length, 1);
    assert.equal(answers[0].transient, true);
    assert.equal(typeof answers[0].ciphertext, 'string');
    assert.equal(answers[0].value, undefined);

    const candidateAnswer = await prisma.candidateAnswer.findFirst({
      where: { user_id: user.id, canonical_question: 'Verifieringskod' },
    });
    assert.equal(candidateAnswer, null);
  });
});

test('reusable answers persist to candidate memory and update the apply profile', async () => {
  await runWithTenant(user.id, async () => {
    const next = parsePreferences(user.preferences_json);
    next.apply_requests = [{ key: 'drivers_license', label: 'Körkort' }];
    await prisma.user.update({
      where: { id: user.id },
      data: { preferences_json: JSON.stringify(next) },
    });
  });

  const { job, task } = await createBlockedTask();
  const waitpoint = await createAnswerWaitpoint(job.id, task);

  const result = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    waitpoint.id,
    [{ label: 'Körkort', value: 'B' }],
  ));

  assert.equal(result.ok, true);

  await runWithTenant(user.id, async () => {
    const candidateAnswer = await prisma.candidateAnswer.findFirst({
      where: { user_id: user.id, canonical_question: 'Körkort', verified: true },
    });
    assert.ok(candidateAnswer);
    assert.equal((candidateAnswer.answer as { text: string }).text, 'B');

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    const prefs = parsePreferences(updated.preferences_json);
    assert.equal(prefs.apply_profile.körkort, 'B');
    assert.equal(prefs.apply_requests.some((r) => r.key === 'drivers_license' || r.label === 'Körkort'), false);
  });
});

test('resolving the same waitpoint twice is a no-op and does not requeue again', async () => {
  const { job, task } = await createBlockedTask();
  const waitpoint = await createAnswerWaitpoint(job.id, task);

  const first = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    waitpoint.id,
    [{ label: 'City', value: 'Malmö' }],
  ));
  assert.equal(first.ok, true);

  const second = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    waitpoint.id,
    [{ label: 'City', value: 'Göteborg' }],
  ));
  assert.equal(second.ok, false);

  await runWithTenant(user.id, async () => {
    const resolved = await prisma.waitpoint.findUniqueOrThrow({ where: { id: waitpoint.id } });
    assert.equal(resolved.status, 'RESOLVED');
    const updated = await prisma.applyTask.findUniqueOrThrow({ where: { id: task.id } });
    assert.equal(updated.status, 'QUEUED');
    assert.equal(updated.attempt_count, 0);
  });
});

test('answering a waitpoint bound to a non-requeueable task fails closed', async () => {
  const { job, task } = await createBlockedTask('APPROVED', 'FAILED');
  const waitpoint = await createAnswerWaitpoint(job.id, task);

  const result = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    waitpoint.id,
    [{ label: 'City', value: 'Uppsala' }],
  ));

  assert.equal(result.ok, false);

  await runWithTenant(user.id, async () => {
    const unresolved = await prisma.waitpoint.findUniqueOrThrow({ where: { id: waitpoint.id } });
    assert.equal(unresolved.status, 'OPEN');
    const untouched = await prisma.applyTask.findUniqueOrThrow({ where: { id: task.id } });
    assert.equal(untouched.status, 'FAILED');
  });
});

test('a stale cancel epoch prevents the answer from promoting truth', async () => {
  const { job, task } = await createBlockedTask();
  const waitpoint = await createAnswerWaitpoint(job.id, task, {
    cancelEpoch: task.cancel_epoch - 1,
    attemptKey: `${task.id}:${task.attempt_count}:${task.cancel_epoch - 1}`,
  });

  const result = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    waitpoint.id,
    [{ label: 'Stad', value: 'Lund' }],
  ));

  assert.equal(result.ok, false);

  await runWithTenant(user.id, async () => {
    const unresolved = await prisma.waitpoint.findUniqueOrThrow({ where: { id: waitpoint.id } });
    assert.equal(unresolved.status, 'OPEN');
    const answer = await prisma.candidateAnswer.findFirst({
      where: { user_id: user.id, canonical_question: 'Stad' },
    });
    assert.equal(answer, null);
  });
});

test('transient answers open only for the exact task and attempt binding', () => {
  const sealed = sealTransientAnswer('Magic-link code', 'abc123');

  const matching = openTaskBoundTransientAnswers({
    prompt: {
      taskId: 'task-1',
      attemptCount: 3,
      attemptKey: 'task-1:3',
      resumeAttemptCount: 3,
      resumeAttemptKey: 'task-1:3',
    },
    resolution: { answers: [sealed] },
    taskId: 'task-1',
    attemptCount: 3,
  });
  assert.deepEqual(matching, { values: { magic_link_code: 'abc123' }, labels: ['Magic-link code'] });

  const staleAttempt = openTaskBoundTransientAnswers({
    prompt: {
      taskId: 'task-1',
      attemptCount: 3,
      attemptKey: 'task-1:3',
      resumeAttemptCount: 3,
      resumeAttemptKey: 'task-1:3',
    },
    resolution: { answers: [sealed] },
    taskId: 'task-1',
    attemptCount: 2,
  });
  assert.equal(staleAttempt, null);

  const staleTask = openTaskBoundTransientAnswers({
    prompt: {
      taskId: 'task-1',
      attemptCount: 3,
      attemptKey: 'task-1:3',
      resumeAttemptCount: 3,
      resumeAttemptKey: 'task-1:3',
    },
    resolution: { answers: [sealed] },
    taskId: 'task-2',
    attemptCount: 3,
  });
  assert.equal(staleTask, null);
});

test('a resolved answer waitpoint can only resume its own exact task', async () => {
  const { job: jobA, task: taskA } = await createBlockedTask();
  const { task: taskB } = await createBlockedTask();
  const waitpoint = await createAnswerWaitpoint(jobA.id, taskA);

  const result = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    waitpoint.id,
    [{ label: 'Referens', value: 'Anna' }],
  ));
  assert.equal(result.ok, true);

  await runWithTenant(user.id, async () => {
    const a = await prisma.applyTask.findUniqueOrThrow({ where: { id: taskA.id } });
    const b = await prisma.applyTask.findUniqueOrThrow({ where: { id: taskB.id } });
    assert.equal(a.status, 'QUEUED');
    assert.equal(b.status, 'BLOCKED_HUMAN');
  });
});

test('only an exact task/attempt/cancel binding can resume a blocked task', async () => {
  const { job, task } = await createBlockedTask();
  const waitpoint = await createAnswerWaitpoint(job.id, task);

  const result = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    waitpoint.id,
    [{ label: 'Referens', value: 'Anna' }],
  ));
  assert.equal(result.ok, true);

  const staleBinding = await createAnswerWaitpoint(job.id, task, {
    attemptCount: task.attempt_count + 1,
    cancelEpoch: task.cancel_epoch,
    attemptKey: `${task.id}:${task.attempt_count + 1}:${task.cancel_epoch}`,
  });
  const staleAttempt = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    staleBinding.id,
    [{ label: 'Referens', value: 'Bertil' }],
  ));
  assert.equal(staleAttempt.ok, false);

  const staleCancel = await createAnswerWaitpoint(job.id, task, {
    attemptCount: task.attempt_count,
    cancelEpoch: task.cancel_epoch - 1,
    attemptKey: `${task.id}:${task.attempt_count}:${task.cancel_epoch - 1}`,
  });
  const staleEpoch = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    staleCancel.id,
    [{ label: 'Referens', value: 'Cecilia' }],
  ));
  assert.equal(staleEpoch.ok, false);

  await runWithTenant(user.id, async () => {
    const resolved = await prisma.waitpoint.findUniqueOrThrow({ where: { id: waitpoint.id } });
    assert.equal(resolved.status, 'RESOLVED');
    const onlyResolved = await prisma.waitpoint.findMany({ where: { job_key: job.id, status: 'RESOLVED' } });
    assert.equal(onlyResolved.length, 1);
    const candidateAnswers = await prisma.candidateAnswer.count({ where: { user_id: user.id, canonical_question: 'Referens' } });
    assert.equal(candidateAnswers, 1);
  });
});

test('only BLOCKED_HUMAN can be resumed by a waitpoint answer', async () => {
  for (const status of ['FAILED', 'RETRY_SCHEDULED', 'SUBMIT_UNVERIFIED', 'POSSIBLY_COMMITTED', 'UNKNOWN_EXTERNAL_STATE'] as const) {
    const { job, task } = await createBlockedTask('APPROVED', status);
    const waitpoint = await createAnswerWaitpoint(job.id, task);

    const result = await runWithTenant(user.id, async () => answerWaitpoint(
      user.id,
      waitpoint.id,
      [{ label: `${status} answer`, value: 'x' }],
    ));
    assert.equal(result.ok, false, `status ${status} must not be requeued`);

    await runWithTenant(user.id, async () => {
      const unresolved = await prisma.waitpoint.findUniqueOrThrow({ where: { id: waitpoint.id } });
      assert.equal(unresolved.status, 'OPEN', `waitpoint for ${status} must stay open`);
      const untouched = await prisma.applyTask.findUniqueOrThrow({ where: { id: task.id } });
      assert.equal(untouched.status, status, `task ${status} must not change`);
    });
  }
});

test('resolveWaitpointBoundToTask returns RESOLVED and requeues only the exact blocked task', async () => {
  const { job, task } = await createBlockedTask();
  const waitpoint = await runWithTenant(user.id, async () => prisma.waitpoint.create({
    data: {
      user_id: user.id,
      job_key: job.id,
      kind: 'CONFIRM_SUBMIT',
      status: 'OPEN',
      prompt: { taskId: task.id, attemptCount: task.attempt_count, cancelEpoch: task.cancel_epoch },
      reason_code: `test-${randomUUID()}`,
      scope_type: 'JOB',
      scope_key: job.id,
    },
  }));

  const resolved = await runWithTenant(user.id, async () => resolveWaitpointBoundToTask({
    id: waitpoint.id,
    userId: user.id,
    resolution: { confirmed: true },
    binding: { taskId: task.id, attemptCount: task.attempt_count, cancelEpoch: task.cancel_epoch },
  }));

  assert.equal(resolved.waitpoint.status, 'RESOLVED');
  assert.equal(resolved.waitpoint.id, waitpoint.id);

  await runWithTenant(user.id, async () => {
    const updated = await prisma.applyTask.findUniqueOrThrow({ where: { id: task.id } });
    assert.equal(updated.status, 'QUEUED');
    assert.equal(updated.phase, 'WAITPOINT_CONFIRM_SUBMIT_RESOLVED');
  });
});

test('a stale binding on resolveWaitpointBoundToTask raises a stale error and does not requeue', async () => {
  const { job, task } = await createBlockedTask();
  const waitpoint = await runWithTenant(user.id, async () => prisma.waitpoint.create({
    data: {
      user_id: user.id,
      job_key: job.id,
      kind: 'CONFIRM_SUBMIT',
      status: 'OPEN',
      prompt: { taskId: task.id, attemptCount: task.attempt_count, cancelEpoch: task.cancel_epoch },
      reason_code: `test-${randomUUID()}`,
      scope_type: 'JOB',
      scope_key: job.id,
    },
  }));

  await assert.rejects(
    runWithTenant(user.id, async () => resolveWaitpointBoundToTask({
      id: waitpoint.id,
      userId: user.id,
      resolution: { confirmed: true },
      binding: { taskId: task.id, attemptCount: task.attempt_count, cancelEpoch: task.cancel_epoch - 1 },
    })),
    /stale or no longer parked/i,
  );

  await runWithTenant(user.id, async () => {
    const open = await prisma.waitpoint.findUniqueOrThrow({ where: { id: waitpoint.id } });
    assert.equal(open.status, 'OPEN');
    const untouched = await prisma.applyTask.findUniqueOrThrow({ where: { id: task.id } });
    assert.equal(untouched.status, 'BLOCKED_HUMAN');
  });
});

test('double resolve is idempotent and does not requeue twice', async () => {
  const { job, task } = await createBlockedTask();
  const waitpoint = await createAnswerWaitpoint(job.id, task);

  const first = await runWithTenant(user.id, async () => answerWaitpoint(user.id, waitpoint.id, [{ label: 'City', value: 'Malmö' }]));
  assert.equal(first.ok, true);
  assert.equal(first.requeued, 1);

  const second = await runWithTenant(user.id, async () => answerWaitpoint(user.id, waitpoint.id, [{ label: 'City', value: 'Göteborg' }]));
  assert.equal(second.ok, false);

  await runWithTenant(user.id, async () => {
    const resolved = await prisma.waitpoint.findUniqueOrThrow({ where: { id: waitpoint.id } });
    assert.equal(resolved.status, 'RESOLVED');
    const resolution = resolved.resolution as Record<string, unknown>;
    const answers = Array.isArray(resolution.answers) ? (resolution.answers as Record<string, unknown>[]) : [];
    assert.equal(answers.length, 1);
    assert.equal((answers[0] as { value: string }).value, 'Malmö');
    const updated = await prisma.applyTask.findUniqueOrThrow({ where: { id: task.id } });
    assert.equal(updated.status, 'QUEUED');
    assert.equal(updated.attempt_count, 0);
  });
});

test('a transient answer is consumed exactly once and never promoted to verified memory', async () => {
  const { job, task } = await createBlockedTask();
  const waitpoint = await createAnswerWaitpoint(job.id, task);

  const first = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    waitpoint.id,
    [{ label: 'Verifieringskod', value: '123456' }],
  ));
  assert.equal(first.ok, true);
  assert.equal(first.saved, 1);

  const second = await runWithTenant(user.id, async () => answerWaitpoint(
    user.id,
    waitpoint.id,
    [{ label: 'Verifieringskod', value: '654321' }],
  ));
  assert.equal(second.ok, false);

  await runWithTenant(user.id, async () => {
    const resolved = await prisma.waitpoint.findUniqueOrThrow({ where: { id: waitpoint.id } });
    assert.equal(resolved.status, 'RESOLVED');
    const resolution = resolved.resolution as Record<string, unknown>;
    const answers = Array.isArray(resolution.answers) ? (resolution.answers as Record<string, unknown>[]) : [];
    assert.equal(answers.length, 1);
    assert.equal(answers[0].transient, true);
    assert.equal(answers[0].value, undefined);
    const candidateAnswer = await prisma.candidateAnswer.findFirst({
      where: { user_id: user.id, canonical_question: 'Verifieringskod' },
    });
    assert.equal(candidateAnswer, null);
  });
});
