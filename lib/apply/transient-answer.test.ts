import assert from 'node:assert/strict';
import test from 'node:test';
import { openTaskBoundTransientAnswers, sealTransientAnswer } from './transient-answer';

const ORIGINAL_KEY = process.env.APP_ENCRYPTION_KEY;
process.env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

test.after(() => {
  if (ORIGINAL_KEY === undefined) delete process.env.APP_ENCRYPTION_KEY;
  else process.env.APP_ENCRYPTION_KEY = ORIGINAL_KEY;
});

test('transient answers are encrypted and task/attempt bound', () => {
  const sealed = sealTransientAnswer('Verifieringskod', '846201');
  assert.equal(JSON.stringify(sealed).includes('846201'), false);

  const opened = openTaskBoundTransientAnswers({
    prompt: {
      taskId: 'task-1',
      attemptCount: 2,
      attemptKey: 'task-1:2',
      resumeAttemptCount: 1,
      resumeAttemptKey: 'task-1:1',
    },
    resolution: { answers: [sealed] },
    taskId: 'task-1',
    attemptCount: 1,
  });
  assert.deepEqual(opened, {
    values: { verifieringskod: '846201' },
    labels: ['Verifieringskod'],
  });
});

test('transient answers reject stale task/attempt and legacy plaintext', () => {
  const sealed = sealTransientAnswer('OTP', '123456');
  assert.equal(openTaskBoundTransientAnswers({
    prompt: {
      taskId: 'task-1',
      attemptCount: 1,
      attemptKey: 'task-1:1',
      resumeAttemptCount: 1,
      resumeAttemptKey: 'task-1:1',
    },
    resolution: { answers: [sealed] },
    taskId: 'task-1',
    attemptCount: 2,
  }), null);

  const legacy = openTaskBoundTransientAnswers({
    prompt: {
      taskId: 'task-1',
      attemptCount: 1,
      attemptKey: 'task-1:1',
      resumeAttemptCount: 1,
      resumeAttemptKey: 'task-1:1',
    },
    resolution: { answers: [{ label: 'OTP', value: '123456', transient: true }] },
    taskId: 'task-1',
    attemptCount: 1,
  });
  assert.deepEqual(legacy, { values: {}, labels: [] });
});
