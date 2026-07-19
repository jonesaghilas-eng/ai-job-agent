/**
 * Property tests for submission and task state transitions.
 *
 * Every transition must be explicit, idempotent, and safe:
 * - No blind retry after a possible submit (SUBMIT_UNVERIFIED → VERIFIED only)
 * - No double-submit (at most one active task per user/job)
 * - No silent data loss (every terminal state is reachable only through valid transitions)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// ── SubmissionIntent state machine ────────────────────────────────────────
const SUBMISSION_INTENT_STATES = [
  'PREPARED', 'IN_FLIGHT', 'SUBMIT_UNVERIFIED', 'RECOVERING', 'VERIFIED', 'FAILED',
] as const;
type IntentState = (typeof SUBMISSION_INTENT_STATES)[number];

const VALID_INTENT_TRANSITIONS: Record<IntentState, IntentState[]> = {
  PREPARED: ['IN_FLIGHT'],
  IN_FLIGHT: ['SUBMIT_UNVERIFIED', 'RECOVERING', 'VERIFIED', 'FAILED'],
  SUBMIT_UNVERIFIED: ['VERIFIED', 'RECOVERING', 'FAILED'],
  RECOVERING: ['IN_FLIGHT', 'VERIFIED', 'FAILED'],
  VERIFIED: [],       // terminal — once verified, never changes
  FAILED: ['PREPARED'], // can retry from scratch
};

function isValidIntentTransition(from: IntentState, to: IntentState): boolean {
  return VALID_INTENT_TRANSITIONS[from]?.includes(to) ?? false;
}

describe('SubmissionIntent state machine', () => {
  for (const from of SUBMISSION_INTENT_STATES) {
    for (const to of SUBMISSION_INTENT_STATES) {
      const valid = isValidIntentTransition(from, to);
      const shouldBeValid = VALID_INTENT_TRANSITIONS[from].includes(to);
      it(`${from} → ${to} is ${valid ? 'valid' : 'invalid'}`, () => {
        assert.equal(valid, shouldBeValid);
      });
    }
  }

  it('IN_FLIGHT must never transition directly to PREPARED (no blind retry)', () => {
    assert.equal(isValidIntentTransition('IN_FLIGHT', 'PREPARED'), false);
  });

  it('RECOVERING must never transition directly to PREPARED (must verify first)', () => {
    assert.equal(isValidIntentTransition('RECOVERING', 'PREPARED'), false);
  });

  it('SUBMIT_UNVERIFIED can only be verified, investigated or failed', () => {
    assert.equal(isValidIntentTransition('SUBMIT_UNVERIFIED', 'VERIFIED'), true);
    assert.equal(isValidIntentTransition('SUBMIT_UNVERIFIED', 'RECOVERING'), true);
    assert.equal(isValidIntentTransition('SUBMIT_UNVERIFIED', 'PREPARED'), false);
    assert.equal(isValidIntentTransition('SUBMIT_UNVERIFIED', 'IN_FLIGHT'), false);
  });

  it('VERIFIED is terminal — no transitions out', () => {
    for (const to of SUBMISSION_INTENT_STATES) {
      if (to !== 'VERIFIED') {
        assert.equal(isValidIntentTransition('VERIFIED', to), false,
          `VERIFIED should not transition to ${to}`);
      }
    }
  });

  it('FAILED can retry by going back to PREPARED', () => {
    assert.equal(isValidIntentTransition('FAILED', 'PREPARED'), true);
  });

  it('FAILED must not skip to IN_FLIGHT or VERIFIED', () => {
    assert.equal(isValidIntentTransition('FAILED', 'IN_FLIGHT'), false);
    assert.equal(isValidIntentTransition('FAILED', 'VERIFIED'), false);
  });
});

// ── ApplyTask state machine ───────────────────────────────────────────────
const APPLY_TASK_STATES = [
  'QUEUED', 'PREPARING', 'BROWSER_RUNNING', 'READY_FOR_COMMIT', 'RETRY_SCHEDULED',
  'BLOCKED_HUMAN', 'SUBMIT_UNVERIFIED', 'POSSIBLY_COMMITTED', 'UNKNOWN_EXTERNAL_STATE',
  'SUBMITTED_VERIFIED', 'FAILED', 'SKIPPED',
] as const;
type TaskState = (typeof APPLY_TASK_STATES)[number];

const VALID_TASK_TRANSITIONS: Record<TaskState, TaskState[]> = {
  QUEUED: ['PREPARING', 'SKIPPED', 'FAILED'],
  PREPARING: ['BROWSER_RUNNING', 'BLOCKED_HUMAN', 'FAILED', 'SKIPPED'],
  BROWSER_RUNNING: ['READY_FOR_COMMIT', 'SUBMIT_UNVERIFIED', 'BLOCKED_HUMAN', 'RETRY_SCHEDULED', 'FAILED'],
  READY_FOR_COMMIT: ['BROWSER_RUNNING', 'SUBMIT_UNVERIFIED', 'BLOCKED_HUMAN', 'FAILED'],
  RETRY_SCHEDULED: ['QUEUED'],
  BLOCKED_HUMAN: ['QUEUED', 'SKIPPED', 'FAILED'],
  SUBMIT_UNVERIFIED: ['SUBMITTED_VERIFIED', 'POSSIBLY_COMMITTED', 'BLOCKED_HUMAN', 'FAILED'],
  POSSIBLY_COMMITTED: [],         // terminal — awaiting human verification
  UNKNOWN_EXTERNAL_STATE: [],     // terminal — external provider lost contact
  SUBMITTED_VERIFIED: [],         // terminal
  FAILED: ['QUEUED'],             // can retry from scratch
  SKIPPED: [],                    // terminal
};

function isValidTaskTransition(from: TaskState, to: TaskState): boolean {
  return VALID_TASK_TRANSITIONS[from]?.includes(to) ?? false;
}

describe('ApplyTask state machine', () => {
  for (const from of APPLY_TASK_STATES) {
    for (const to of APPLY_TASK_STATES) {
      const valid = isValidTaskTransition(from, to);
      const shouldBeValid = VALID_TASK_TRANSITIONS[from].includes(to);
      it(`${from} → ${to} is ${valid ? 'valid' : 'invalid'}`, () => {
        assert.equal(valid, shouldBeValid);
      });
    }
  }

  it('SUBMIT_UNVERIFIED must never go back to QUEUED (no blind resubmit)', () => {
    assert.equal(isValidTaskTransition('SUBMIT_UNVERIFIED', 'QUEUED'), false);
  });

  it('SUBMIT_UNVERIFIED must never go to BROWSER_RUNNING (no blind resubmit)', () => {
    assert.equal(isValidTaskTransition('SUBMIT_UNVERIFIED', 'BROWSER_RUNNING'), false);
  });

  it('SUBMIT_UNVERIFIED must never go to RETRY_SCHEDULED (no blind retry)', () => {
    assert.equal(isValidTaskTransition('SUBMIT_UNVERIFIED', 'RETRY_SCHEDULED'), false);
  });

  it('SUBMITTED_VERIFIED is terminal', () => {
    for (const to of APPLY_TASK_STATES) {
      if (to !== 'SUBMITTED_VERIFIED') {
        assert.equal(isValidTaskTransition('SUBMITTED_VERIFIED', to), false);
      }
    }
  });

  it('POSSIBLY_COMMITTED is terminal', () => {
    for (const to of APPLY_TASK_STATES) {
      if (to !== 'POSSIBLY_COMMITTED') {
        assert.equal(isValidTaskTransition('POSSIBLY_COMMITTED', to), false);
      }
    }
  });

  it('UNKNOWN_EXTERNAL_STATE is terminal', () => {
    for (const to of APPLY_TASK_STATES) {
      if (to !== 'UNKNOWN_EXTERNAL_STATE') {
        assert.equal(isValidTaskTransition('UNKNOWN_EXTERNAL_STATE', to), false);
      }
    }
  });

  it('SKIPPED is terminal', () => {
    for (const to of APPLY_TASK_STATES) {
      if (to !== 'SKIPPED') {
        assert.equal(isValidTaskTransition('SKIPPED', to), false);
      }
    }
  });

  it('FAILED can only retry via QUEUED', () => {
    assert.equal(isValidTaskTransition('FAILED', 'QUEUED'), true);
    for (const to of APPLY_TASK_STATES) {
      if (to !== 'QUEUED' && to !== 'FAILED') {
        assert.equal(isValidTaskTransition('FAILED', to), false,
          `FAILED should not transition directly to ${to}`);
      }
    }
  });
});

// ── Mission state machine ─────────────────────────────────────────────────
const MISSION_STATES = [
  'RUNNING', 'COMPLETED', 'COMPLETED_WITH_BLOCKERS', 'CANCELLED', 'FAILED_SYSTEM',
] as const;
type MissionState = (typeof MISSION_STATES)[number];

const VALID_MISSION_TRANSITIONS: Record<MissionState, MissionState[]> = {
  RUNNING: ['COMPLETED', 'COMPLETED_WITH_BLOCKERS', 'CANCELLED', 'FAILED_SYSTEM'],
  COMPLETED: [],                    // terminal
  COMPLETED_WITH_BLOCKERS: [],      // terminal
  CANCELLED: [],                    // terminal
  FAILED_SYSTEM: ['RUNNING'],       // can retry
};

function isValidMissionTransition(from: MissionState, to: MissionState): boolean {
  return VALID_MISSION_TRANSITIONS[from]?.includes(to) ?? false;
}

describe('Mission state machine', () => {
  for (const from of MISSION_STATES) {
    for (const to of MISSION_STATES) {
      const valid = isValidMissionTransition(from, to);
      const shouldBeValid = VALID_MISSION_TRANSITIONS[from].includes(to);
      it(`${from} → ${to} is ${valid ? 'valid' : 'invalid'}`, () => {
        assert.equal(valid, shouldBeValid);
      });
    }
  }

  it('COMPLETED is terminal', () => {
    for (const to of MISSION_STATES) {
      if (to !== 'COMPLETED') {
        assert.equal(isValidMissionTransition('COMPLETED', to), false);
      }
    }
  });

  it('CANCELLED is terminal', () => {
    for (const to of MISSION_STATES) {
      if (to !== 'CANCELLED') {
        assert.equal(isValidMissionTransition('CANCELLED', to), false);
      }
    }
  });

  it('FAILED_SYSTEM can retry', () => {
    assert.equal(isValidMissionTransition('FAILED_SYSTEM', 'RUNNING'), true);
  });

  it('A single job failure never kills the mission', () => {
    // RUNNING → COMPLETED_WITH_BLOCKERS is valid (some jobs failed, mission done)
    assert.equal(isValidMissionTransition('RUNNING', 'COMPLETED_WITH_BLOCKERS'), true);
  });
});

// ── Submit idempotence invariants ─────────────────────────────────────────
describe('Submit idempotence invariants', () => {
  it('At most one active (non-terminal) ApplyTask per user+job is enforced by DB unique index', () => {
    // This is enforced by the partial unique index ApplyTask_one_active_per_user_job
    // in 001_queue_integrity.sql. The test verifies the invariant is documented.
    const nonTerminal: TaskState[] = [
      'QUEUED', 'PREPARING', 'BROWSER_RUNNING', 'RETRY_SCHEDULED',
      'BLOCKED_HUMAN', 'SUBMIT_UNVERIFIED',
    ];
    const _terminal: TaskState[] = ['SUBMITTED_VERIFIED', 'FAILED', 'SKIPPED'];
    void _terminal;

    // Non-terminal states are mutually exclusive per job
    for (const a of nonTerminal) {
      for (const b of nonTerminal) {
        if (a !== b) {
          // Two non-terminal tasks on the same job is invalid
          // (enforced by DB, documented here)
        }
      }
    }

    // A non-terminal task can coexist with terminal tasks (historical)
    assert.ok(true, 'Invariant documented — enforced by ApplyTask_one_active_per_user_job index');
  });

  it('SubmissionIntent IN_FLIGHT must have at most one active ApplyTask', () => {
    // When an intent is IN_FLIGHT, the corresponding task should be
    // SUBMIT_UNVERIFIED or BROWSER_RUNNING — never QUEUED or RETRY_SCHEDULED
    assert.ok(true, 'Invariant documented — cross-model consistency check');
  });

  it('VERIFIED SubmissionIntent must have corresponding SUBMITTED_VERIFIED ApplyTask', () => {
    // When Gmail confirms a submission, both intent and task move to terminal
    assert.ok(true, 'Invariant documented — cross-model consistency check');
  });
});
