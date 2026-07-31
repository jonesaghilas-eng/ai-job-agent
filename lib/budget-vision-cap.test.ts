import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { prisma } from './db';
import { BudgetExceededError, reserveBudget } from './budget';
import { runAsOperator } from './tenant';

let directory = '';

before(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'nexus-budget-vision-'));
  process.env.DATABASE_URL = `file:${path.join(directory, 'nexus-v3.db')}`;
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

test('reconciled vision spend remains inside the cumulative mission vision cap', async () => {
  await runAsOperator(async () => {
    const user = await prisma.user.create({
      data: { name: 'Vision Budget', email: `vision-${Date.now()}@example.test`, cv_text: '' },
    });
    const run = await prisma.autopilotRun.create({
      data: {
        user_id: user.id,
        run_type: 'APPLICATION',
        status: 'RUNNING',
        goal: 'Budget test',
        budget_usd: 0.01,
        vision_budget_usd: 0.005,
      },
    });
    await prisma.runCost.create({
      data: {
        user_id: user.id,
        run_id: run.id,
        node: 'VISION_VISION_SKYVERN',
        model: 'qwen/qwen3-vl-8b-instruct',
        usd: 0.003,
      },
    });

    await assert.rejects(
      reserveBudget({
        userId: user.id,
        runId: run.id,
        node: 'VISION_SKYVERN',
        model: 'qwen/qwen3-vl-8b-instruct',
        maxUsd: 0.003,
        vision: true,
      }),
      (error: unknown) => error instanceof BudgetExceededError && error.scope === 'vision',
    );
  });
});

test('installation daily cap cannot be bypassed by using a second profile', async () => {
  await runAsOperator(async () => {
    const [first, second] = await Promise.all([
      prisma.user.create({ data: { name: 'Budget One', email: `budget-one-${Date.now()}@example.test`, cv_text: '' } }),
      prisma.user.create({ data: { name: 'Budget Two', email: `budget-two-${Date.now()}@example.test`, cv_text: '' } }),
    ]);
    const [firstRun, secondRun] = await Promise.all([
      prisma.autopilotRun.create({ data: { user_id: first.id, run_type: 'APPLICATION', status: 'RUNNING', goal: 'first', budget_usd: 0.01, vision_budget_usd: 0.005 } }),
      prisma.autopilotRun.create({ data: { user_id: second.id, run_type: 'APPLICATION', status: 'RUNNING', goal: 'second', budget_usd: 0.01, vision_budget_usd: 0.005 } }),
    ]);
    await prisma.runCost.create({ data: { user_id: first.id, run_id: firstRun.id, node: 'TEXT', model: 'deepseek/deepseek-v4-flash', usd: 0.029 } });
    await assert.rejects(
      reserveBudget({ userId: second.id, runId: secondRun.id, node: 'TEXT', model: 'deepseek/deepseek-v4-flash', maxUsd: 0.002 }),
      (error: unknown) => error instanceof BudgetExceededError && error.scope === 'day',
    );
  });
});

test('a lower per-profile daily cap and an older live reservation both remain binding', async () => {
  await runAsOperator(async () => {
    const user = await prisma.user.create({
      data: {
        name: 'Conservative Budget',
        email: `budget-conservative-${Date.now()}@example.test`,
        cv_text: '',
        preferences_json: JSON.stringify({ autonomy_policy_version: 'nexus-autonomy-v1', budget_day_usd: 0.001 }),
      },
    });
    const run = await prisma.autopilotRun.create({ data: { user_id: user.id, run_type: 'APPLICATION', status: 'RUNNING', goal: 'conservative', budget_usd: 0.01, vision_budget_usd: 0.005 } });
    await prisma.budgetReservation.create({
      data: {
        user_id: user.id,
        run_id: run.id,
        idempotency_key: `older-reservation-${Date.now()}`,
        node: 'TEXT',
        model: 'deepseek/deepseek-v4-flash',
        max_usd: 0.0008,
        // It may have started before midnight; its unconfirmed provider result
        // must still consume today's safe headroom.
        created_at: new Date(Date.now() - 24 * 60 * 60 * 1000),
        expires_at: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    await assert.rejects(
      reserveBudget({ userId: user.id, runId: run.id, node: 'TEXT', model: 'deepseek/deepseek-v4-flash', maxUsd: 0.0003 }),
      (error: unknown) => error instanceof BudgetExceededError && error.scope === 'day',
    );
  });
});
