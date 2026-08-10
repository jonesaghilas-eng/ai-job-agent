import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { before, after } from 'node:test';
import { execSync } from 'node:child_process';
import { prisma } from './db';
import { runWithTenant, runAsOperator } from './tenant';
import { identifyReconcilableReservations, computePlanHash, applyReconciliation } from './budget-reconciliation';

let tmp: string;
let user: { id: string };
const now = new Date('2026-08-09T15:00:00.000Z');

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-budget-recon-'));
  process.env.DATABASE_URL = `file:${path.join(tmp, 'nexus-v3.db')}`;
  process.env.NEXUS_ISOLATED_RUNTIME = 'true';
  (globalThis as unknown as { prisma?: unknown }).prisma = undefined;
  execSync(`bash "${path.join(process.cwd(), 'mac-app', 'apply-local-migrations.sh')}"`, {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    stdio: 'pipe',
  });

  user = await prisma.user.create({
    data: { name: 'Budget Reconciliation Test', email: 'budget-recon@example.test', cv_text: '' },
  });
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function makeReservation(attemptStatus: string, overrides: {
  attemptAgeDays?: number;
  dispatchedAtDays?: number;
  errorCode?: string;
} = {}) {
  return runWithTenant(user.id, async () => {
    const reservation = await prisma.budgetReservation.create({
      data: {
        user_id: user.id,
        run_id: 'run-1',
        idempotency_key: `key-${Date.now()}-${Math.random()}`,
        node: 'SCORING',
        model: 'deepseek/deepseek-v4-flash',
        max_usd: 0.001,
        expires_at: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000),
      },
    });
    const attemptAge = overrides.attemptAgeDays ?? 0;
    const createdAt = new Date(now.getTime() - attemptAge * 24 * 60 * 60 * 1000 - 2 * 60 * 1000);
    const dispatchedAt = overrides.dispatchedAtDays != null
      ? new Date(now.getTime() - overrides.dispatchedAtDays * 24 * 60 * 60 * 1000)
      : null;
    const attempt = await prisma.modelCallAttempt.create({
      data: {
        user_id: user.id,
        run_id: 'run-1',
        call_attempt_key: reservation.idempotency_key,
        task_kind: reservation.node,
        model: reservation.model,
        status: attemptStatus,
        reservation_id: reservation.id,
        reserved_usd: reservation.max_usd,
        error_code: overrides.errorCode ?? null,
        created_at: createdAt,
        dispatched_at: dispatchedAt,
      },
    });
    return { reservation, attempt };
  });
}

test('OUTCOME_UNKNOWN and UNKNOWN_COST remain locked after 1, 24 and 365 days', async () => {
  for (const days of [1, 24, 365]) {
    const { reservation } = await makeReservation('OUTCOME_UNKNOWN', { attemptAgeDays: days });
    const { actions, untouched } = await identifyReconcilableReservations({
      reservationId: reservation.id,
    });
    assert.equal(actions.length, 0, `day ${days}: should not propose any action`);
    const locked = untouched.find((u) => u.reservationId === reservation.id);
    assert.ok(locked, `day ${days}: should appear in untouched`);
    assert.equal(locked?.reason, 'OUTCOME_UNKNOWN_LOCKED');
    assert.equal(locked?.proposed.reservationStatus, undefined);
    assert.equal(locked?.proposed.attemptStatus, undefined);
    assert.equal(locked?.proposed.actualUsd, undefined);
  }

  const { reservation: unknownCost } = await makeReservation('UNKNOWN_COST', { attemptAgeDays: 365 });
  const { actions } = await identifyReconcilableReservations({ reservationId: unknownCost.id });
  assert.equal(actions.length, 0);
});

test('NOT_DISPATCHED local policy denial can be released with $0', async () => {
  const { reservation } = await makeReservation('NOT_DISPATCHED', {
    attemptAgeDays: 1,
    errorCode: 'MODEL_REQUEST_POLICY_DENIED',
  });

  const { actions, untouched } = await identifyReconcilableReservations({
    reservationId: reservation.id,
  });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].reason, 'NOT_DISPATCHED_LOCAL_DENIAL');
  assert.equal(actions[0].proposed.reservationStatus, 'RELEASED');
  assert.equal(actions[0].proposed.attemptStatus, 'SETTLED');
  assert.equal(actions[0].proposed.actualUsd, 0);
  assert.equal(untouched.length, 0);

  const planHash = computePlanHash(actions);
  const result = await applyReconciliation({ filters: { reservationId: reservation.id }, planHash });
  assert.equal(result.performed, 1);
  assert.equal(result.skipped, 0);

  await runAsOperator(async () => {
    const updatedReservation = await prisma.budgetReservation.findUnique({ where: { id: reservation.id } });
    assert.equal(updatedReservation?.status, 'RELEASED');

    const updatedAttempt = await prisma.modelCallAttempt.findFirst({
      where: { reservation_id: reservation.id },
      orderBy: { created_at: 'desc' },
    });
    assert.equal(updatedAttempt?.status, 'SETTLED');
    assert.equal(updatedAttempt?.actual_usd, 0);
  });
});

test('DISPATCHED without provider outcome is moved to OUTCOME_UNKNOWN, never assumed $0', async () => {
  const { reservation } = await makeReservation('DISPATCHED', {
    attemptAgeDays: 0,
    dispatchedAtDays: 1,
  });

  const { actions } = await identifyReconcilableReservations({
    reservationId: reservation.id,
  });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].reason, 'STALE_DISPATCHED');
  assert.notEqual(actions[0].proposed.reservationStatus, 'RELEASED');
  assert.equal(actions[0].proposed.attemptStatus, 'OUTCOME_UNKNOWN');
  assert.equal(actions[0].proposed.actualUsd, undefined);

  const planHash = computePlanHash(actions);
  const result = await applyReconciliation({ filters: { reservationId: reservation.id }, planHash });
  assert.equal(result.performed, 1);

  await runAsOperator(async () => {
    const updatedReservation = await prisma.budgetReservation.findUnique({ where: { id: reservation.id } });
    assert.equal(updatedReservation?.status, 'RESERVED');
    assert.ok(updatedReservation && updatedReservation.expires_at.getTime() > now.getTime());

    const updatedAttempt = await prisma.modelCallAttempt.findFirst({
      where: { reservation_id: reservation.id },
      orderBy: { created_at: 'desc' },
    });
    assert.equal(updatedAttempt?.status, 'OUTCOME_UNKNOWN');
    assert.equal(updatedAttempt?.actual_usd, null);
    assert.equal(updatedAttempt?.error_code, 'RECONCILE_STALE_DISPATCHED');
  });
});

test('active ExternalAgentRun blocks release', async () => {
  const { reservation } = await makeReservation('NOT_DISPATCHED', {
    attemptAgeDays: 1,
    errorCode: 'MODEL_REQUEST_POLICY_DENIED',
  });

  await runWithTenant(user.id, async () => {
    await prisma.externalAgentRun.create({
      data: {
        user_id: user.id,
        job_key: 'job-1',
        attempt_key: 'a1',
        engine: 'stagehand',
        status: 'RUNNING',
        budget_reservation_id: reservation.id,
      },
    });
  });

  const { actions, untouched } = await identifyReconcilableReservations({
    reservationId: reservation.id,
  });
  assert.equal(actions.length, 0);
  const blocked = untouched.find((u) => u.reservationId === reservation.id);
  assert.equal(blocked?.reason, 'ACTIVE_EXTERNAL_RUN');
});

test('re-applying a stale plan does not change rows', async () => {
  const { reservation } = await makeReservation('NOT_DISPATCHED', {
    attemptAgeDays: 1,
    errorCode: 'MODEL_REQUEST_POLICY_DENIED',
  });

  const { actions } = await identifyReconcilableReservations({ reservationId: reservation.id });
  const planHash = computePlanHash(actions);

  const first = await applyReconciliation({ filters: { reservationId: reservation.id }, planHash });
  assert.equal(first.performed, 1);

  // A second invocation with the same old plan hash sees the reservation is no
  // longer RESERVED and therefore the plan hash no longer matches. No rows are
  // changed because the CAS did not match.
  await assert.rejects(
    () => applyReconciliation({ filters: { reservationId: reservation.id }, planHash }),
    /RECONCILE_PLAN_MISMATCH/,
  );

  const fresh = await identifyReconcilableReservations({ reservationId: reservation.id });
  assert.equal(fresh.actions.length, 0);
  assert.equal(fresh.untouched.length, 0);
});

test('active ExternalAgentRun that starts between dry-run and apply rolls back the transaction', async () => {
  const { reservation, attempt } = await makeReservation('NOT_DISPATCHED', {
    attemptAgeDays: 1,
    errorCode: 'MODEL_REQUEST_POLICY_DENIED',
  });

  const { actions } = await identifyReconcilableReservations({ reservationId: reservation.id });
  const planHash = computePlanHash(actions);

  // Simulate a worker starting an external run after the plan was computed.
  await runWithTenant(user.id, async () => {
    await prisma.externalAgentRun.create({
      data: {
        user_id: user.id,
        job_key: 'job-1',
        attempt_key: `race-${reservation.id}`,
        engine: 'stagehand',
        status: 'RUNNING',
        budget_reservation_id: reservation.id,
      },
    });
  });

  await assert.rejects(
    () => applyReconciliation({ filters: { reservationId: reservation.id }, planHash }),
    /RECONCILE_ACTIVE_EXTERNAL_RUN/,
  );

  await runAsOperator(async () => {
    const updatedReservation = await prisma.budgetReservation.findUnique({ where: { id: reservation.id } });
    assert.equal(updatedReservation?.status, 'RESERVED', 'reservation must not change when CAS rolls back');

    const updatedAttempt = await prisma.modelCallAttempt.findFirst({
      where: { reservation_id: reservation.id },
      orderBy: { created_at: 'desc' },
    });
    assert.equal(updatedAttempt?.status, 'NOT_DISPATCHED', 'attempt must not change when CAS rolls back');

    const audit = await prisma.jobEvent.findFirst({
      where: { job_key: attempt.call_attempt_key, source: 'reconciler' },
    });
    assert.equal(audit, null, 'no audit JobEvent should be written when CAS rolls back');
  });
});
