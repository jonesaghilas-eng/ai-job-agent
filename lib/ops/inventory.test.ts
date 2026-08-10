import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { before, after } from 'node:test';
import { execSync } from 'node:child_process';
import { prisma } from '../db';
import { runAsOperator, runWithTenant } from '../tenant';
import { collectProductionInventory, archiveItems, resolveItems, recordOperatorReview } from './inventory';

let tmp: string;
let user: { id: string };
const now = new Date('2026-07-20T12:00:00.000Z');
const anHourAgo = new Date(now.getTime() - 60 * 60 * 1000);

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-inventory-'));
  process.env.DATABASE_URL = `file:${path.join(tmp, 'nexus-v3.db')}`;
  (globalThis as unknown as { prisma?: unknown }).prisma = undefined;
  execSync(`bash "${path.join(process.cwd(), 'mac-app', 'apply-local-migrations.sh')}"`, {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    stdio: 'pipe',
  });

  user = await prisma.user.create({
    data: { name: 'Inventory Test', email: 'inventory@example.test', cv_text: '' },
  });
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('inventory classifies dead letters, tasks, external runs and reservations', async () => {
  await runWithTenant(user.id, async () => {
    await prisma.deadLetter.create({
      data: {
        task_type: 'SCORING',
        attempts: 1,
        last_error: 'connection timed out',
        payload: { jobId: 'job-1' },
      },
    });
    await prisma.deadLetter.create({
      data: {
        task_type: 'FINAL_SUBMIT',
        attempts: 3,
        last_error: 'submit denied',
        payload: { jobId: 'job-2' },
      },
    });

    const run = await prisma.applyRun.create({
      data: { user_id: user.id, status: 'RUNNING' },
    });
    await prisma.applyTask.create({
      data: {
        apply_run_id: run.id,
        job_id: 'job-3',
        status: 'SUBMIT_UNVERIFIED',
      },
    });
    await prisma.applyTask.create({
      data: {
        apply_run_id: run.id,
        job_id: 'job-4',
        status: 'QUEUED',
      },
    });

    await prisma.externalAgentRun.create({
      data: {
        job_key: 'job-5',
        attempt_key: 'a1',
        status: 'UNKNOWN_EXTERNAL_STATE',
        engine: 'stagehand',
      },
    });
    await prisma.externalAgentRun.create({
      data: {
        job_key: 'job-6',
        attempt_key: 'a2',
        status: 'FAILED',
        engine: 'skyvern',
      },
    });

    await prisma.budgetReservation.create({
      data: {
        run_id: 'run-1',
        idempotency_key: 'key-1',
        node: 'VISION',
        model: 'qwen/qwen3-vl-8b-instruct',
        max_usd: 0.001,
        expires_at: anHourAgo,
        user_id: user.id,
      },
    });
    await prisma.budgetReservation.create({
      data: {
        run_id: 'run-2',
        idempotency_key: 'key-2',
        node: 'SCORING',
        model: 'deepseek/deepseek-v4-flash',
        max_usd: 0.001,
        expires_at: new Date(now.getTime() + 60 * 60 * 1000),
        user_id: user.id,
      },
    });

    const inventory = await collectProductionInventory(true, now);
    assert.equal(inventory.items.length, 8);
    assert.equal(inventory.totals.submission_unsafe, 3); // FINAL_SUBMIT dead letter, SUBMIT_UNVERIFIED task, UNKNOWN_EXTERNAL_STATE run
    assert.equal(inventory.totals.retryable, 2); // SCORING timeout, QUEUED task
    assert.equal(inventory.totals.safe_to_archive, 1); // expired reservation with no active correlation
    assert.equal(inventory.totals.operator_review, 2); // FAILED external run, active reservation
  });
});

test('archive and resolve only act on safe or reviewed dead letters and create audit events', async () => {
  await runAsOperator(async () => {
    const safe = await prisma.deadLetter.create({
      data: {
        task_type: 'SCORING',
        attempts: 5,
        last_error: 'permanently rejected',
        payload: { jobId: 'job-archive' },
        user_id: user.id,
      },
    });
    const reviewable = await prisma.deadLetter.create({
      data: {
        task_type: 'UNKNOWN',
        attempts: 1,
        last_error: 'unknown failure',
        payload: { jobId: 'job-resolve' },
        user_id: user.id,
      },
    });
    const retryable = await prisma.deadLetter.create({
      data: {
        task_type: 'DRAFTING',
        attempts: 1,
        last_error: 'network timeout',
        payload: { jobId: 'job-retryable' },
        user_id: user.id,
      },
    });
    const unsafe = await prisma.deadLetter.create({
      data: {
        task_type: 'FINAL_SUBMIT',
        attempts: 1,
        last_error: 'submit denied',
        payload: { jobId: 'job-unsafe' },
        user_id: user.id,
      },
    });

    const archiveResult = await archiveItems([safe.id], 'operator archive', now);
    assert.equal(archiveResult.archived, 1);
    assert.equal(archiveResult.auditEvents, 1);

    const resolveResult = await resolveItems([reviewable.id], 'operator resolve', now);
    assert.equal(resolveResult.resolved, 1, 'operator_review dead letter may be resolved after review');
    assert.equal(resolveResult.auditEvents, 1);

    const retryableResult = await resolveItems([retryable.id], 'operator resolve', now);
    assert.equal(retryableResult.resolved, 0, 'retryable dead letter must not be resolved and hidden');
    assert.equal(retryableResult.skipped, 1);

    const unsafeResult = await archiveItems([unsafe.id], 'operator unsafe', now);
    assert.equal(unsafeResult.skipped, 1);
    assert.equal(unsafeResult.archived, 0);

    const archived = await prisma.deadLetter.findUnique({ where: { id: safe.id } });
    assert.ok(archived?.archived_at);
    assert.equal(archived?.archive_reason, 'operator archive');

    const resolved = await prisma.deadLetter.findUnique({ where: { id: reviewable.id } });
    assert.ok(resolved?.resolved_at);

    const stillRetryable = await prisma.deadLetter.findUnique({ where: { id: retryable.id } });
    assert.equal(stillRetryable?.resolved_at, null, 'retryable item remains visible');

    const stillUnsafe = await prisma.deadLetter.findUnique({ where: { id: unsafe.id } });
    assert.equal(stillUnsafe?.archived_at, null);
    assert.equal(stillUnsafe?.resolved_at, null);

    const events = await prisma.jobEvent.count({
      where: { event_code: { in: ['INVENTORY_ARCHIVE', 'INVENTORY_RESOLVE'] } },
    });
    assert.equal(events, 2);
  });
});

test('PII is redacted recursively and BROWSER_APPLY is submission-unsafe', async () => {
  await runAsOperator(async () => {
    const payload = {
      password: 'SuperSecret123!',
      otp: '123456',
      ssn: '123-45-6789',
      address: { street: '123 Main St', city: 'Springfield', zip: '12345' },
      nested: { deep: { email: 'user@example.com', cv: 'Full CV text here' } },
      jobId: 'job-7',
    };

    const unsafe = await prisma.deadLetter.create({
      data: {
        task_type: 'BROWSER_APPLY',
        attempts: 1,
        last_error: 'final submit blocked',
        payload,
        user_id: user.id,
      },
    });

    const inventory = await collectProductionInventory(true, now);
    const item = inventory.items.find((i) => i.id === unsafe.id);
    assert.ok(item);
    assert.equal(item?.disposition, 'submission_unsafe');
    assert.equal(item?.piiRedacted.task_type, 'BROWSER_APPLY');
    assert.equal(item?.piiRedacted.has_payload, true);
    assert.equal(item?.piiRedacted.attempts, 1);
    assert.equal((item?.piiRedacted as Record<string, unknown>).password, undefined);
    assert.equal((item?.piiRedacted as Record<string, unknown>).otp, undefined);
    assert.equal((item?.piiRedacted as Record<string, unknown>).ssn, undefined);
    assert.equal((item?.piiRedacted as Record<string, unknown>).address, undefined);
    assert.equal((item?.piiRedacted as Record<string, unknown>).nested, undefined);
    assert.equal((item?.piiRedacted as Record<string, unknown>).jobId, undefined);
  });
});

test('archive and resolve skip non-dead-letter and non-matching dispositions', async () => {
  await runAsOperator(async () => {
    const safe = await prisma.deadLetter.create({
      data: {
        task_type: 'SCORING',
        attempts: 5,
        last_error: 'permanently rejected',
        payload: { jobId: 'job-archive' },
        user_id: user.id,
      },
    });
    const retryable = await prisma.deadLetter.create({
      data: {
        task_type: 'DRAFTING',
        attempts: 1,
        last_error: 'network timeout',
        payload: { jobId: 'job-resolve' },
        user_id: user.id,
      },
    });
    const unsafe = await prisma.deadLetter.create({
      data: {
        task_type: 'FINAL_SUBMIT',
        attempts: 1,
        last_error: 'submit denied',
        payload: { jobId: 'job-unsafe' },
        user_id: user.id,
      },
    });
    const review = await prisma.deadLetter.create({
      data: {
        task_type: 'UNKNOWN',
        attempts: 1,
        last_error: 'unknown failure',
        payload: { jobId: 'job-review' },
        user_id: user.id,
      },
    });

    const archiveAll = await archiveItems([safe.id, retryable.id, unsafe.id, review.id], 'operator archive', now);
    assert.equal(archiveAll.archived, 1, 'only safe_to_archive dead letters are archived');
    assert.equal(archiveAll.skipped, 3);

    const resolveAll = await resolveItems([safe.id, retryable.id, unsafe.id, review.id], 'operator resolve', now);
    assert.equal(resolveAll.resolved, 1, 'only operator_review dead letters are resolved');
    assert.equal(resolveAll.skipped, 2, 'retryable and submission-unsafe are skipped; safe is already archived');

    const unsafeRow = await prisma.deadLetter.findUnique({ where: { id: unsafe.id } });
    assert.equal(unsafeRow?.archived_at, null);
    assert.equal(unsafeRow?.resolved_at, null);

    const reviewRow = await prisma.deadLetter.findUnique({ where: { id: review.id } });
    assert.equal(reviewRow?.archived_at, null);
    assert.ok(reviewRow?.resolved_at, 'operator_review item may be resolved after review');
    assert.equal(reviewRow?.archive_reason, null);
  });
});

test('recordOperatorReview writes a JobEvent and does not mutate the item', async () => {
  await runAsOperator(async () => {
    const review = await prisma.deadLetter.create({
      data: {
        task_type: 'UNKNOWN',
        attempts: 1,
        last_error: 'unknown failure',
        payload: { jobId: 'job-review' },
        user_id: user.id,
      },
    });

    const inventory = await collectProductionInventory(true, now);
    const item = inventory.items.find((i) => i.id === review.id);
    assert.ok(item);
    assert.equal(item?.disposition, 'operator_review');

    const result = await recordOperatorReview(review.id, user.id, 'op-1', 'operator reviewed this item', now);
    assert.ok(result.eventId);

    const event = await prisma.jobEvent.findUnique({ where: { id: result.eventId } });
    assert.ok(event);
    assert.equal(event?.event_code, 'INVENTORY_REVIEWED');
    assert.equal(event?.user_id, user.id);
    assert.equal((event?.payload as Record<string, unknown>).operator_id, 'op-1');

    const unchanged = await prisma.deadLetter.findUnique({ where: { id: review.id } });
    assert.equal(unchanged?.archived_at, null);
    assert.equal(unchanged?.resolved_at, null);
    assert.equal(unchanged?.archive_reason, null);
  });
});

test('recordOperatorReview requires operator_review or submission_unsafe disposition', async () => {
  await runAsOperator(async () => {
    const safe = await prisma.deadLetter.create({
      data: {
        task_type: 'SCORING',
        attempts: 5,
        last_error: 'permanently rejected',
        payload: { jobId: 'job-review-safe' },
        user_id: user.id,
      },
    });

    await assert.rejects(
      () => recordOperatorReview(safe.id, user.id, 'op-1', 'operator review', now),
      /INVENTORY_REVIEW_DISPOSITION_INVALID/,
    );
  });
});

test('recordOperatorReview rejects cross-tenant item', async () => {
  await runAsOperator(async () => {
    const other = await prisma.user.create({
      data: { name: 'Other', email: 'other@example.test', cv_text: '' },
    });
    const review = await prisma.deadLetter.create({
      data: {
        task_type: 'UNKNOWN',
        attempts: 1,
        last_error: 'unknown failure',
        payload: { jobId: 'job-review-tenant' },
        user_id: other.id,
      },
    });

    await assert.rejects(
      () => recordOperatorReview(review.id, user.id, 'op-1', 'operator review', now),
      /INVENTORY_ITEM_NOT_FOUND/,
    );
  });
});

test('budget reservation with dispatched model call is operator review, not safe', async () => {
  await runAsOperator(async () => {
    const reservation = await prisma.budgetReservation.create({
      data: {
        run_id: 'run-dispatched',
        idempotency_key: 'dispatched-key',
        node: 'SCORING',
        model: 'deepseek/deepseek-v4-flash',
        max_usd: 0.001,
        expires_at: new Date(now.getTime() - 60 * 60 * 1000),
        user_id: user.id,
      },
    });
    await prisma.modelCallAttempt.create({
      data: {
        user_id: user.id,
        run_id: 'run-dispatched',
        call_attempt_key: 'dispatched-key',
        task_kind: 'SCORING',
        model: 'deepseek/deepseek-v4-flash',
        status: 'DISPATCHED',
        reservation_id: reservation.id,
        reserved_usd: 0.001,
      },
    });

    const inventory = await collectProductionInventory(true, now);
    const item = inventory.items.find((i) => i.id === reservation.id);
    assert.ok(item);
    assert.equal(item?.disposition, 'operator_review');
    assert.ok(item?.reason.includes('in-flight'));
  });
});
