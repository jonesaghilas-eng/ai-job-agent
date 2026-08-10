import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseWaitpointTaskBinding } from './waitpoint';

describe('waitpoint task binding', () => {
  it('accepts only a complete task/attempt/cancellation snapshot', () => {
    assert.deepEqual(parseWaitpointTaskBinding({
      taskId: 'task-1',
      attemptCount: 2,
      cancelEpoch: 4,
    }), { taskId: 'task-1', attemptCount: 2, cancelEpoch: 4 });
  });

  it('rejects legacy or partial prompts so another task cannot be resumed', () => {
    assert.equal(parseWaitpointTaskBinding({ taskId: 'task-1', attemptCount: 2 }), null);
    assert.equal(parseWaitpointTaskBinding({ taskId: 'task-1', attemptCount: 0, cancelEpoch: 0 }), null);
    assert.equal(parseWaitpointTaskBinding({}), null);
  });
});
