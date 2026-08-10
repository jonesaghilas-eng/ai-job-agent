/**
 * G6 — Real ATS portal prepare-only validation.
 *
 * Creates a single PREPARE_ONLY ApplyRun pointing at a real job application
 * URL, spawns a local worker with model engines disabled, and waits for the
 * worker to park at a waitpoint (CONFIRM_SUBMIT, CAPTCHA_HANDOFF,
 * MISSING_VERIFIED_FACT, etc.). The run is marked prepare-only, so the worker
 * MUST NOT click the final submit button regardless of environment variables.
 *
 * Run with an explicit URL:
 *   REAL_JOB_URL=https://job-boards.greenhouse.io/... NEXUS_ALLOW_REAL_PORTAL_PREP=true npx tsx scripts/run-real-portal-prep.ts
 */

import { spawn, execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { assertDisposableTestDatabase, assertExampleUser } from '../lib/scenario-runner-safety';

const DB_URL = process.env.DATABASE_URL ?? `file:${os.homedir()}/.nexus-data/nexus-v3.db`;
assertDisposableTestDatabase('run-real-portal-prep', DB_URL);
assertExampleUser(process.env.NEXUS_LOCAL_USER_EMAIL ?? 'test@example.com', 'run-real-portal-prep');
if (process.env.NEXUS_ALLOW_REAL_PORTAL_PREP !== 'true') {
  throw new Error('run-real-portal-prep requires NEXUS_ALLOW_REAL_PORTAL_PREP=true and a real job URL');
}
process.env.DATABASE_URL = DB_URL;

const REAL_JOB_URL = process.env.REAL_JOB_URL;
if (!REAL_JOB_URL) {
  throw new Error('run-real-portal-prep requires REAL_JOB_URL environment variable');
}
const realJobUrl = REAL_JOB_URL;
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const WORKER_DIR = path.join(REPO_ROOT, 'worker');

let prisma: typeof import('../lib/db').prisma;
let createApplyRun: typeof import('../lib/apply/run').createApplyRun;
let TERMINAL: typeof import('../lib/apply/run').TERMINAL;
let runWithTenant: typeof import('../lib/tenant').runWithTenant;
let runAsOperator: typeof import('../lib/tenant').runAsOperator;
let setOperator: typeof import('../lib/tenant').setOperator;

async function loadDependencies() {
  ({ prisma } = await import('../lib/db'));
  ({ createApplyRun, TERMINAL } = await import('../lib/apply/run'));
  ({ runWithTenant, runAsOperator, setOperator } = await import('../lib/tenant'));
  setOperator();
}

function parseEnv(path: string) {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf-8').split('\n')) {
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

function loadKeychainSecrets() {
  const service = 'com.nexus.desktop.secret';
  const names = ['APP_ENCRYPTION_KEY', 'WORKER_SECRET'];
  for (const name of names) {
    if (process.env[name]) continue;
    try {
      const value = execSync(`security find-generic-password -s ${service} -a ${name} -w 2>/dev/null`, { encoding: 'utf-8' }).trim();
      if (value) process.env[name] = value;
    } catch { /* not in keychain */ }
  }
}

function startWorker(logPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const shell = spawn(
      'bash',
      [
        '-c',
        `cd ${WORKER_DIR}; STAGEHAND_ENABLED=false SKYVERN_ENABLED=false POLL_INTERVAL_MS=5000 NEXUS_LOCAL_MODE=true nohup node node_modules/tsx/dist/cli.mjs src/index.ts > ${logPath} 2>&1 & echo $!`,
      ],
      { cwd: REPO_ROOT, env: { ...workerEnv, ...process.env } },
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

async function stopWorker(pid: number) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch { /* may already be gone */ }
  // Give the worker a moment to release the browser profile before the next run.
  await new Promise((resolve) => setTimeout(resolve, 2000));
}

async function waitForTerminal(taskId: string, timeoutMs = 10 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = await runAsOperator(() =>
      prisma.applyTask.findUnique({ where: { id: taskId }, select: { status: true, phase: true, last_error: true } }),
    );
    if (task && TERMINAL.has(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  return await runAsOperator(() =>
    prisma.applyTask.findUnique({ where: { id: taskId }, select: { status: true, phase: true, last_error: true } }),
  );
}

async function main() {
  loadKeychainSecrets();
  await loadDependencies();

  const email = 'test@example.com';
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) throw new Error(`Test user ${email} not found. Run scripts/seed-isolated.ts first.`);

  const { jobId, runId, taskId } = await runWithTenant(user.id, async () => {
    const sep = realJobUrl.includes('?') ? '&' : '?';
    const jobUrl = `${realJobUrl}${sep}nexus-g6-prep=${randomUUID()}`;
    const job = await prisma.job.create({
      data: {
        user_id: user.id,
        title: 'G6 Real Portal Prep',
        company: 'Real ATS',
        description: 'Real ATS portal prepare-only validation (no submit).',
        url: jobUrl,
        apply_method: 'FORM',
        apply_target: realJobUrl,
        status: 'NEW',
      },
    });
    const result = await createApplyRun({ user, jobIds: [job.id], mode: 'PREPARE_ONLY' });
    const task = result.run.tasks[0];
    if (!task) throw new Error('No apply task created');
    return { jobId: job.id, runId: result.run.id, taskId: task.id };
  });

  const logPath = '/tmp/worker-real-portal-prep.log';
  const pid = await startWorker(logPath);
  const task = await waitForTerminal(taskId);
  await stopWorker(pid);

  const run = await runAsOperator(() => prisma.applyRun.findUnique({ where: { id: runId }, select: { status: true } }));
  const costs = await runAsOperator(() => prisma.runCost.aggregate({
    where: { user_id: user.id, run_id: runId },
    _sum: { usd: true },
  }));

  console.log('--- G6 REAL PORTAL PREP ---');
  console.log(`Job: ${jobId}`);
  console.log(`Run: ${runId}`);
  console.log(`Task: ${taskId}`);
  console.log(`Task status: ${task?.status ?? 'UNKNOWN'}`);
  console.log(`Task phase: ${task?.phase ?? ''}`);
  console.log(`Task lastError: ${task?.last_error ?? ''}`);
  console.log(`Run status: ${run?.status ?? 'UNKNOWN'}`);
  console.log(`Total cost: $${(costs._sum.usd ?? 0).toFixed(6)}`);
  console.log(`Worker log: ${logPath}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
