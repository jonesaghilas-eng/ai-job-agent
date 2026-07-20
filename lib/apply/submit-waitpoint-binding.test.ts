import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindResolvedSubmitPreauthorization,
  hasExactSubmitAttemptBinding,
  submitAttemptKey,
} from './submit-waitpoint-binding';

const binding = { taskId: 'task-1', attemptCount: 2, cancelEpoch: 7 };

test('binds a confirmed unbound submit preauthorization to one exact attempt', () => {
  const prompt = bindResolvedSubmitPreauthorization(
    { summary: 'reviewed' },
    { confirmed: true },
    binding,
  );
  assert(prompt);
  assert.equal(prompt.taskId, binding.taskId);
  assert.equal(prompt.attemptCount, binding.attemptCount);
  assert.equal(prompt.cancelEpoch, binding.cancelEpoch);
  assert.equal(prompt.attemptKey, submitAttemptKey(binding));
  assert.equal(hasExactSubmitAttemptBinding(prompt, binding), true);
});

test('never binds a denial or recycles a stale attempt authorization', () => {
  assert.equal(
    bindResolvedSubmitPreauthorization({}, { confirmed: false }, binding),
    null,
  );
  const stale = {
    taskId: binding.taskId,
    attemptCount: 1,
    cancelEpoch: binding.cancelEpoch,
    attemptKey: `${binding.taskId}:1:${binding.cancelEpoch}`,
  };
  assert.equal(
    bindResolvedSubmitPreauthorization(stale, { confirmed: true }, binding),
    null,
  );
  assert.equal(hasExactSubmitAttemptBinding(stale, binding), false);
});

test('accepts an existing exact binding without changing its authority', () => {
  const exact = {
    taskId: binding.taskId,
    attemptCount: binding.attemptCount,
    cancelEpoch: binding.cancelEpoch,
    attemptKey: submitAttemptKey(binding),
  };
  assert.deepEqual(
    bindResolvedSubmitPreauthorization(exact, { confirmed: true }, binding),
    exact,
  );
});
