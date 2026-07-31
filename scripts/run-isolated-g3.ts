/**
 * Create a test-portal job, start a FULL_AUTOPILOT run, and poll until terminal.
 *
 * Run after the isolated stack and seed are up:
 *   DATABASE_URL=file:/tmp/.../nexus-v3.db APP_URL=http://127.0.0.1:PORT PORTAL_URL=http://localhost:3999 npx tsx scripts/run-isolated-g3.ts
 */

import { randomUUID } from 'node:crypto';
import { prisma } from '../lib/db';
import { createApplyRun, TERMINAL } from '../lib/apply/run';
import { draftForJob } from '../lib/apply/draft';
import { runWithTenant, runAsOperator } from '../lib/tenant';

const USER_ID = 'cf99c52c-dc84-465f-ad06-c757896fd919';
const PORTAL_URL = process.env.PORTAL_URL || 'http://localhost:3999';
const APP_URL = process.env.APP_URL || 'http://127.0.0.1:3210';
const SCENARIO = process.env.SCENARIO || 'missing-fields';

async function portalReset() {
  const res = await fetch(`${PORTAL_URL}/admin/inject/reset`, { method: 'POST' });
  if (!res.ok) throw new Error(`portal reset failed: ${res.status}`);
  await res.text();
}

async function portalInject(scenario: string) {
  const res = await fetch(`${PORTAL_URL}/admin/inject/${scenario}`, { method: 'POST' });
  if (!res.ok) throw new Error(`portal inject failed: ${res.status}`);
  await res.text();
}

async function createJobAndRun(scenario: string) {
  return runWithTenant(USER_ID, async () => {
    const unique = randomUUID();
    const job = await prisma.job.create({
      data: {
        title: 'G3 Test Portal Engineer',
        company: 'Nexus Test',
        description: `G3 ${scenario} scenario.`,
        url: `${PORTAL_URL}/apply?scenario=${scenario}&unique=${unique}&guest=true`,
        apply_method: 'FORM',
        apply_target: `${PORTAL_URL}/apply?guest=true`,
        status: 'NEW',
      },
    });
    const user = await prisma.user.findUnique({ where: { id: USER_ID } });
    if (!user) throw new Error('Seed user not found');
    await draftForJob(user, job.id);
    const result = await createApplyRun({ user, jobIds: [job.id], mode: 'FULL_AUTOPILOT' });
    const task = result.run.tasks[0];
    if (!task) throw new Error('No apply task created');
    return { jobId: job.id, runId: result.run.id, taskId: task.id };
  });
}

async function waitForTerminal(taskId: string, timeoutMs = 6 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const task = await runAsOperator(() => prisma.applyTask.findUnique({ where: { id: taskId } }));
    if (!task) throw new Error('Task disappeared');
    if (TERMINAL.has(task.status)) return task;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return runAsOperator(() => prisma.applyTask.findUnique({ where: { id: taskId } }));
}

async function runCostUsd(runId: string, userId: string, runStartedAt: Date | null) {
  const adhocRunId = `adhoc-${userId}`;
  const windowStart = runStartedAt ? new Date(runStartedAt.getTime() - 60_000) : new Date(0);
  const agg = await runAsOperator(() => prisma.runCost.aggregate({
    where: {
      run_id: { in: [runId, adhocRunId] },
      occurred_at: { gte: windowStart },
    },
    _sum: { usd: true, input_tokens: true, output_tokens: true },
  }));
  return {
    usd: agg._sum.usd ?? 0,
    inputTokens: agg._sum.input_tokens ?? 0,
    outputTokens: agg._sum.output_tokens ?? 0,
  };
}

async function main() {
  await portalReset();
  const { jobId, runId, taskId } = await createJobAndRun(SCENARIO);
  console.log(`Created job ${jobId}, run ${runId}, task ${taskId}`);

  const task = await waitForTerminal(taskId);
  const run = await runAsOperator(() => prisma.applyRun.findUnique({ where: { id: runId } }));
  const costs = await runCostUsd(runId, USER_ID, run?.started_at ?? null);

  console.log('--- G3 RESULT ---');
  console.log(`Task status: ${task?.status ?? 'UNKNOWN'}`);
  console.log(`Task phase: ${task?.phase ?? ''}`);
  console.log(`Task lastError: ${task?.last_error ?? ''}`);
  console.log(`Run status: ${run?.status ?? 'UNKNOWN'}`);
  console.log(`Run cost: $${costs.usd.toFixed(6)} (inputTokens=${costs.inputTokens}, outputTokens=${costs.outputTokens})`);

  const details = await runAsOperator(() => prisma.runCost.findMany({
    where: { run_id: runId },
    orderBy: { occurred_at: 'asc' },
    select: { node: true, model: true, usd: true, input_tokens: true, output_tokens: true, occurred_at: true },
  }));
  console.log('--- RunCost rows ---');
  for (const row of details) {
    console.log(`${row.node} ${row.model} $${row.usd.toFixed(6)} in=${row.input_tokens} out=${row.output_tokens} at ${row.occurred_at?.toISOString() ?? ''}`);
  }

  const statusRes = await fetch(`${PORTAL_URL}/admin/status`);
  const portal = await statusRes.json();
  console.log('--- Portal applications ---');
  console.log(JSON.stringify(portal.applications, null, 2));

  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
