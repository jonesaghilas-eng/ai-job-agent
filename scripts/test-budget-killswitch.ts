import { execSync } from 'node:child_process';
import os from 'node:os';
import type { FormField } from '../lib/forms';
import { requireLiveDatabaseTestOptIn } from './live-db-test-guard';

const _REPO_ROOT = '/Users/zina/ai-job-agent';
void _REPO_ROOT;
const DB_URL = process.env.DATABASE_URL ?? `file:${os.homedir()}/.nexus-data/nexus-v3.db`;

requireLiveDatabaseTestOptIn('test-budget-killswitch', DB_URL);
if (process.env.NEXUS_ALLOW_PAID_MODEL_TESTS !== 'true') {
  throw new Error('test-budget-killswitch requires NEXUS_ALLOW_PAID_MODEL_TESTS=true');
}
process.env.DATABASE_URL = DB_URL;
process.env.NEXUS_RUN_USD_CAP = '0.00005';
process.env.NEXUS_DAY_USD_CAP = '0.00005';

// The intentionally live model-cost probe must not initialize Prisma or
// encryption helpers before the explicit database opt-in has been checked.
let prisma: typeof import('../lib/db').prisma;
let createApplyRun: typeof import('../lib/apply/run').createApplyRun;
let mapFormFields: typeof import('../lib/forms').mapFormFields;
let budgetStatus: typeof import('../lib/budget').budgetStatus;
let encryptSecret: typeof import('../lib/crypto').encryptSecret;
let maskSecret: typeof import('../lib/crypto').maskSecret;
let runWithTenant: typeof import('../lib/tenant').runWithTenant;

async function loadBudgetProbeDependencies() {
  ({ prisma } = await import('../lib/db'));
  ({ createApplyRun } = await import('../lib/apply/run'));
  ({ mapFormFields } = await import('../lib/forms'));
  ({ budgetStatus } = await import('../lib/budget'));
  ({ encryptSecret, maskSecret } = await import('../lib/crypto'));
  ({ runWithTenant } = await import('../lib/tenant'));
}

function loadKeychainSecrets() {
  const service = 'com.nexus.desktop.secret';
  const names = ['APP_ENCRYPTION_KEY', 'OPENROUTER_API_KEY'];
  for (const name of names) {
    if (process.env[name]) continue;
    try {
      const value = execSync(`security find-generic-password -s ${service} -a ${name} -w 2>/dev/null`, { encoding: 'utf-8' }).trim();
      if (value) process.env[name] = value;
    } catch { /* not in keychain */ }
  }
}

async function ensureOpenRouterKey(userId: string): Promise<string | null> {
  const raw = process.env.OPENROUTER_API_KEY;
  if (!raw) return null;
  const ciphertext = encryptSecret(raw);
  const masked = maskSecret(raw);
  const existing = await prisma.apiKey.findFirst({
    where: { user_id: userId, provider: 'openrouter', is_active: true },
    orderBy: { created_at: 'desc' },
  });
  if (existing) {
    await prisma.apiKey.update({ where: { id: existing.id }, data: { ciphertext, masked, is_active: true } });
    return existing.id;
  }
  const key = await prisma.apiKey.create({
    data: {
      user_id: userId,
      provider: 'openrouter',
      label: 'Test OpenRouter key',
      ciphertext,
      masked,
      is_active: true,
    },
  });
  return key.id;
}

async function cleanup(keyId: string | null, runId: string, jobId: string, userId: string) {
  await prisma.runCost.deleteMany({ where: { run_id: runId } }).catch(() => {});
  await prisma.applyTask.deleteMany({ where: { job_id: jobId } }).catch(() => {});
  await prisma.applyRun.deleteMany({ where: { id: runId } }).catch(() => {});
  await prisma.application.deleteMany({ where: { job_id: jobId } }).catch(() => {});
  await prisma.waitpoint.deleteMany({ where: { job_key: jobId } }).catch(() => {});
  await prisma.job.delete({ where: { id: jobId } }).catch(() => {});
  if (keyId) {
    await prisma.apiKey.deleteMany({ where: { id: keyId, user_id: userId } }).catch(() => {});
  }
}

async function main() {
  loadKeychainSecrets();
  await loadBudgetProbeDependencies();

  const user = await prisma.user.findUnique({ where: { email: 'test@example.com' } });
  if (!user) throw new Error('Test user not found');

  const openRouterKeyId = await ensureOpenRouterKey(user.id);
  if (!openRouterKeyId) {
    throw new Error('OPENROUTER_API_KEY not found in keychain or env');
  }

  let killSwitchTripped = false;
  let runId = '';
  let jobId = '';

  await runWithTenant(user.id, async () => {
    const job = await prisma.job.create({
      data: {
        title: 'Budget Kill-Switch Test',
        company: 'Nexus Test',
        description: 'Test that a real model charge trips the budget kill-switch.',
        url: 'http://localhost:3999/apply',
        apply_method: 'FORM',
        apply_target: 'http://localhost:3999/apply',
        status: 'NEW',
        user_id: user.id,
      },
    });
    jobId = job.id;

    const runResult = await createApplyRun({ user, jobIds: [job.id], mode: 'FULL_AUTOPILOT' });
    runId = runResult.run.id;

    const fields: FormField[] = [
      { name: 'firstName', label: 'First name', type: 'text', required: true },
      { name: 'lastName', label: 'Last name', type: 'text', required: true },
      { name: 'email', label: 'Email', type: 'email', required: true },
      { name: 'salaryExpectation', label: 'Salary expectation', type: 'text', required: false },
    ];

    console.log('Calling mapFormFields with a real OpenRouter model...');
    const mapResult = await mapFormFields(user, job, fields, { provider: 'Generic', url: 'http://localhost:3999/apply', step: 1 }, {}, runId);
    console.log('mapFormFields returned', mapResult.answers.length, 'answers');

    const status = await budgetStatus(runId);
    console.log('Budget status:', JSON.stringify(status, null, 2));

    const runCost = await prisma.runCost.aggregate({ where: { run_id: runId }, _sum: { usd: true } });
    console.log('RunCost total:', runCost._sum.usd);

    killSwitchTripped = !status.withinBudget;

    if (killSwitchTripped) {
      console.log('PASS: Budget kill-switch tripped (real model charge exceeded tiny cap).');
    } else {
      console.log('FAIL: Budget kill-switch did not trip. runUsd < runCap or no cost recorded.');
    }

    await cleanup(openRouterKeyId, runId, jobId, user.id);
  });

  await prisma.$disconnect();
  process.exit(killSwitchTripped ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
