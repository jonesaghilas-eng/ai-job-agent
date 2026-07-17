import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { User } from '@prisma/client';
import {
  executeAutonomousEmailApplication,
  strictEmailRecipientFromTarget,
  verifiedEmailExecutionTarget,
} from './host-email-executor';

describe('deterministic host email executor', () => {
  it('accepts one exact structured recipient and rejects addresses embedded in prose', () => {
    assert.equal(
      strictEmailRecipientFromTarget('mailto:jobs@example.se?subject=Ansokan'),
      'jobs@example.se',
    );
    assert.equal(strictEmailRecipientFromTarget('Send this to jobs@example.se'), null);
    assert.equal(strictEmailRecipientFromTarget('jobs@example.se,evil@example.net'), null);
  });

  it('requires a verified recipient and an HTTPS job origin', () => {
    assert.deepEqual(verifiedEmailExecutionTarget({
      id: 'job-1',
      user_id: 'user-1',
      title: 'Engineer',
      company: 'Example',
      url: 'https://careers.example.se/jobs/1',
      apply_method: 'EMAIL',
      apply_target: 'mailto:jobs@example.se',
    }), {
      recipient: 'jobs@example.se',
      origin: 'https://careers.example.se',
    });
    assert.equal(verifiedEmailExecutionTarget({
      id: 'job-2',
      user_id: 'user-1',
      title: 'Engineer',
      company: 'Example',
      url: 'http://careers.example.se/jobs/1',
      apply_method: 'EMAIL',
      apply_target: 'jobs@example.se',
    }), null);
  });

  it('does not touch durable state without explicit version-bound email consent', async () => {
    const user = {
      id: 'user-1',
      preferences_json: JSON.stringify({ auto_apply: true }),
    } as User;
    const result = await executeAutonomousEmailApplication({
      user,
      job: {
        id: 'job-1',
        user_id: user.id,
        title: 'Engineer',
        company: 'Example',
        url: 'https://example.se/jobs/1',
        apply_method: 'EMAIL',
        apply_target: 'jobs@example.se',
      },
      autopilotRunId: 'run-1',
      applyRunId: 'apply-run-1',
    });
    assert.deepEqual(result, {
      status: 'BLOCKED',
      taskId: null,
      reason: 'EMAIL_CONSENT_REQUIRED',
    });
  });

  it('consumes the one-use grant before send and parks unknown outcomes without retry', () => {
    const source = readFileSync(new URL('./host-email-executor.ts', import.meta.url), 'utf8');
    const issueAt = source.indexOf('issueSideEffectGrant(');
    const consumeAt = source.indexOf('consumeSideEffectGrant(');
    const sendAt = source.indexOf('autoApplyEmail(');
    assert.ok(issueAt >= 0 && consumeAt > issueAt && sendAt > consumeAt);
    assert.match(source, /markSideEffectGrantPossiblyCommitted/);
    assert.match(source, /ApplyTaskStatus\.SUBMIT_UNVERIFIED/);
    assert.doesNotMatch(source, /next_attempt_at:\s*new Date/);
  });
});
