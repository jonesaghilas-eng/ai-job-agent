import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { requireLiveDatabaseTestOptIn } from './live-db-test-guard';

const REPO_ROOT = '/Users/zina/ai-job-agent';
const PORTAL_URL = 'http://localhost:3999';
const WORKER_DIR = `${REPO_ROOT}/worker`;
const DB_URL = process.env.DATABASE_URL ?? `file:${os.homedir()}/.nexus-data/nexus-v3.db`;

requireLiveDatabaseTestOptIn('test-confirm-submit', DB_URL);
process.env.DATABASE_URL = DB_URL;

// Static ESM imports execute before this file can enforce its live-DB guard.
// Keep all database, tenant and secret-bearing modules behind the guard and
// the explicit Keychain/runtime configuration in main().
let prisma: typeof import('../lib/db').prisma;
let createApplyRun: typeof import('../lib/apply/run').createApplyRun;
let runWithTenant: typeof import('../lib/tenant').runWithTenant;
let runAsOperator: typeof import('../lib/tenant').runAsOperator;
let resolveWaitpoint: typeof import('../lib/waitpoint').resolveWaitpoint;
let APPLY_ACCOUNT_PASSWORD_PROVIDER: typeof import('../lib/apply-account').APPLY_ACCOUNT_PASSWORD_PROVIDER;
let encryptSecret: typeof import('../lib/crypto').encryptSecret;
let maskSecret: typeof import('../lib/crypto').maskSecret;

async function loadConfirmSubmitDependencies() {
  ({ prisma } = await import('../lib/db'));
  ({ createApplyRun } = await import('../lib/apply/run'));
  ({ runWithTenant, runAsOperator } = await import('../lib/tenant'));
  ({ resolveWaitpoint } = await import('../lib/waitpoint'));
  ({ APPLY_ACCOUNT_PASSWORD_PROVIDER } = await import('../lib/apply-account'));
  ({ encryptSecret, maskSecret } = await import('../lib/crypto'));
}

function loadRuntimeEnv() {
  const runtimeEnv = `${REPO_ROOT}/.nexus-data/runtime.env`;
  try {
    const env = parseEnv(runtimeEnv);
    for (const [k, v] of Object.entries(env)) {
      if (process.env[k] === undefined) process.env[k] = v;
    }
  } catch { /* runtime.env may not exist */ }
}

function loadKeychainSecrets() {
  const service = 'com.nexus.desktop.secret';
  const names = ['APP_ENCRYPTION_KEY'];
  for (const name of names) {
    if (process.env[name]) continue;
    try {
      const value = execSync(`security find-generic-password -s ${service} -a ${name} -w 2>/dev/null`, { encoding: 'utf-8' }).trim();
      if (value) process.env[name] = value;
    } catch { /* not in keychain */ }
  }
}

async function ensureTestApplyPassword(userId: string) {
  const ciphertext = encryptSecret('password');
  const masked = maskSecret('password');
  const existing = await prisma.apiKey.findFirst({
    where: { user_id: userId, provider: APPLY_ACCOUNT_PASSWORD_PROVIDER, is_active: true },
    orderBy: { created_at: 'desc' },
  });
  if (existing) {
    await prisma.apiKey.update({ where: { id: existing.id }, data: { ciphertext, masked, is_active: true } });
  } else {
    await prisma.apiKey.create({
      data: {
        user_id: userId,
        provider: APPLY_ACCOUNT_PASSWORD_PROVIDER,
        label: 'Apply account password',
        ciphertext,
        masked,
        is_active: true,
      },
    });
  }
}

function parseEnv(envPath: string) {
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

const workerEnv = parseEnv(`${WORKER_DIR}/.env`);

function startWorker(logPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const shell = spawn(
      'bash',
      [
        '-c',
        // This is a submit-state-machine test, not an AI integration test.
        `cd ${WORKER_DIR}; set -a; source .env; set +a; STAGEHAND_ENABLED=false SKYVERN_ENABLED=false POLL_INTERVAL_MS=5000 nohup node node_modules/tsx/dist/cli.mjs src/index.ts > ${logPath} 2>&1 & echo $!`,
      ],
      { cwd: REPO_ROOT, env: { ...process.env, ...workerEnv } },
    );
    let pid = '';
    shell.stdout.on('data', (data) => { pid += data.toString(); });
    shell.on('close', () => {
      const m = pid.match(/\d+/);
      if (m) resolve(Number(m[0]));
      else reject(new Error('could not get worker pid'));
    });
    shell.on('error', reject);
  });
}

async function stopWorker(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 1000));
  try {
    process.kill(pid, 'SIGKILL');
  } catch { /* already stopped */ }
}

async function waitForTaskStatus(taskId: string, statuses: string[], timeoutMs = 5 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const task = await runAsOperator(async () => await prisma.applyTask.findUnique({ where: { id: taskId } }));
    if (task && statuses.includes(task.status)) return task;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return runAsOperator(async () => await prisma.applyTask.findUnique({ where: { id: taskId } }));
}

async function main() {
  loadRuntimeEnv();
  loadKeychainSecrets();
  await loadConfirmSubmitDependencies();

  const user = await prisma.user.findUnique({ where: { email: 'test@example.com' } });
  if (!user) throw new Error('Test user not found');

  // Ensure the test portal login password and auto_submit=false.
  await ensureTestApplyPassword(user.id);
  await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify({ ...JSON.parse(user.preferences_json || '{}'), auto_submit: false }) } });

  const result = { paused: false, resumed: false, replayed: false };

  await runWithTenant(user.id, async () => {
    const job = await prisma.job.create({
      data: {
        title: 'Confirm Submit Test',
        company: 'Nexus Test',
        description: 'Test CONFIRM_SUBMIT pause/resume.',
        url: `${PORTAL_URL}/apply`,
        apply_method: 'FORM',
        apply_target: `${PORTAL_URL}/apply`,
        status: 'NEW',
        user_id: user.id,
      },
    });

    const runResult = await createApplyRun({ user, jobIds: [job.id], mode: 'FULL_AUTOPILOT' });
    const runId = runResult.run.id;
    const taskId = runResult.run.tasks[0].id;

    const logPath = '/tmp/worker-confirm-submit.log';
    let pid: number | undefined;
    try {
      pid = await startWorker(logPath);
      const task = await waitForTaskStatus(taskId, ['BLOCKED_HUMAN']);
      if (task?.status === 'BLOCKED_HUMAN' && task?.phase === 'CONFIRM_SUBMIT') {
        result.paused = true;
        console.log('CONFIRM_SUBMIT pause observed:', task.status, task.phase);
      } else {
        console.log('CONFIRM_SUBMIT pause not observed:', task?.status, task?.phase);
      }
    } finally {
      await stopWorker(pid);
    }

    if (!result.paused) {
      console.log('FAIL: worker did not pause at CONFIRM_SUBMIT');
      await cleanup(runId, job.id, user.id);
      return;
    }

    // Resolve the CONFIRM_SUBMIT waitpoint and re-queue the task.
    const waitpoint = await prisma.waitpoint.findFirst({ where: { job_key: job.id, kind: 'CONFIRM_SUBMIT', status: 'OPEN' } });
    if (waitpoint) {
      await resolveWaitpoint({ id: waitpoint.id, resolution: { confirmed: true } });
      await prisma.applyTask.updateMany({
        where: { id: taskId, status: 'BLOCKED_HUMAN' },
        data: {
          status: 'QUEUED',
          phase: 'WAITPOINT_CONFIRM_SUBMIT_RESOLVED',
          next_attempt_at: new Date(),
          lease_until: null,
          worker_id: null,
          last_error: null,
          attempt_count: 0,
        },
      });
    }

    // Count FORM_MAP RunCost rows before resuming to detect replay.
    const beforeResumption = await prisma.runCost.count({ where: { run_id: runId, node: 'FORM_MAP' } });
    console.log('FORM_MAP run-cost rows before resumption:', beforeResumption);

    try {
      pid = await startWorker(logPath);
      const task = await waitForTaskStatus(taskId, ['SUBMITTED_VERIFIED', 'SUBMIT_UNVERIFIED', 'FAILED', 'BLOCKED_HUMAN']);
      console.log('After resume:', task?.status, task?.phase);
      if (task?.status === 'SUBMITTED_VERIFIED') {
        result.resumed = true;
      }
      const afterResumption = await prisma.runCost.count({ where: { run_id: runId, node: 'FORM_MAP' } });
      console.log('FORM_MAP run-cost rows after resumption:', afterResumption);
      result.replayed = afterResumption > beforeResumption;
    } finally {
      await stopWorker(pid);
    }

    await cleanup(runId, job.id, user.id);
  });

  await prisma.$disconnect();

  if (result.paused && result.resumed && !result.replayed) {
    console.log('PASS: CONFIRM_SUBMIT pause/resume worked without replaying LLM form mapping.');
    process.exit(0);
  } else {
    console.log('FAIL: paused=', result.paused, 'resumed=', result.resumed, 'replayed=', result.replayed);
    process.exit(1);
  }
}

async function cleanup(runId: string, jobId: string, userId: string) {
  await prisma.runCost.deleteMany({ where: { run_id: runId } }).catch(() => {});
  await prisma.applyTask.deleteMany({ where: { job_id: jobId } }).catch(() => {});
  await prisma.applyRun.deleteMany({ where: { id: runId } }).catch(() => {});
  await prisma.application.deleteMany({ where: { job_id: jobId } }).catch(() => {});
  await prisma.waitpoint.deleteMany({ where: { job_key: jobId } }).catch(() => {});
  await prisma.submissionIntent.deleteMany({ where: { job_key: jobId } }).catch(() => {});
  await prisma.job.delete({ where: { id: jobId } }).catch(() => {});
  await prisma.apiKey.deleteMany({ where: { user_id: userId, provider: APPLY_ACCOUNT_PASSWORD_PROVIDER } }).catch(() => {});
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
