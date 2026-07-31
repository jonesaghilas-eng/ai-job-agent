/**
 * G7 / G8 — resolve an existing CONFIRM_SUBMIT waitpoint (or create a new job/run)
 * and let the worker click the real submit button.
 *
 * Examples:
 *   # G7 — resume the existing Greenhouse demo
 *   NEXUS_ALLOW_LIVE_DB_TESTS=1 npx tsx scripts/run-confirm-submit.ts
 *
 *   # G8 — create a new real job and submit
 *   NEXUS_ALLOW_LIVE_DB_TESTS=1 USER_EMAIL=jones.aghilas@gmail.com \
 *     CREATE_JOB_URL=https://... CREATE_JOB_TITLE="Real Job" \
 *     npx tsx scripts/run-confirm-submit.ts
 */

import { spawn, execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { requireLiveDatabaseTestOptIn } from './live-db-test-guard';

const DB_URL = process.env.DATABASE_URL ?? `file:${os.homedir()}/.nexus-data/nexus-v3.db`;
requireLiveDatabaseTestOptIn('run-confirm-submit', DB_URL);
process.env.DATABASE_URL = DB_URL;

const USER_EMAIL = process.env.USER_EMAIL ?? 'test@example.com';
const CREATE_JOB_URL = process.env.CREATE_JOB_URL;
const CREATE_JOB_TITLE = process.env.CREATE_JOB_TITLE ?? 'Real application';
const CREATE_JOB_COMPANY = process.env.CREATE_JOB_COMPANY ?? 'Real company';
const TASK_ID = process.env.TASK_ID;

const REPO_ROOT = '/Users/zina/ai-job-agent';
const WORKER_DIR = `${REPO_ROOT}/worker`;

let prisma: typeof import('../lib/db').prisma;
let createApplyRun: typeof import('../lib/apply/run').createApplyRun;
let TERMINAL: typeof import('../lib/apply/run').TERMINAL;
let runWithTenant: typeof import('../lib/tenant').runWithTenant;
let runAsOperator: typeof import('../lib/tenant').runAsOperator;
let resolveWaitpoint: typeof import('../lib/waitpoint').resolveWaitpoint;

async function loadDependencies() {
  ({ prisma } = await import('../lib/db'));
  ({ createApplyRun, TERMINAL } = await import('../lib/apply/run'));
  ({ runWithTenant, runAsOperator } = await import('../lib/tenant'));
  ({ resolveWaitpoint } = await import('../lib/waitpoint'));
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
  try { process.kill(pid, 'SIGTERM'); } catch { /* may already be gone */ }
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

  const user = await prisma.user.findUnique({ where: { email: USER_EMAIL } });
  if (!user) throw new Error(`User ${USER_EMAIL} not found`);

  const { jobId, runId, taskId } = await runWithTenant(user.id, async () => {
    if (CREATE_JOB_URL) {
      const sep = CREATE_JOB_URL.includes('?') ? '&' : '?';
      const jobUrl = `${CREATE_JOB_URL}${sep}nexus-g8-${randomUUID()}`;
      const job = await prisma.job.create({
        data: {
          user_id: user.id,
          title: CREATE_JOB_TITLE,
          company: CREATE_JOB_COMPANY,
          description: 'G8 exactly one real application.',
          url: jobUrl,
          apply_method: 'FORM',
          apply_target: CREATE_JOB_URL,
          status: 'NEW',
        },
      });
      const result = await createApplyRun({ user, jobIds: [job.id], mode: 'FULL_AUTOPILOT' });
      const task = result.run.tasks[0];
      if (!task) throw new Error('No apply task created');
      return { jobId: job.id, runId: result.run.id, taskId: task.id };
    }

    if (TASK_ID) {
      const task = await prisma.applyTask.findUnique({ where: { id: TASK_ID, user_id: user.id } });
      if (!task) throw new Error(`Task ${TASK_ID} not found`);
      return { jobId: task.job_id, runId: task.apply_run_id, taskId: task.id };
    }

    // Default: latest BLOCKED_HUMAN/CONFIRM_SUBMIT for this user (the G6 demo).
    const task = await prisma.applyTask.findFirst({
      where: { user_id: user.id, status: 'BLOCKED_HUMAN', phase: 'CONFIRM_SUBMIT' },
      orderBy: { created_at: 'desc' },
    });
    if (!task) throw new Error('No BLOCKED_HUMAN/CONFIRM_SUBMIT task found for user');
    return { jobId: task.job_id, runId: task.apply_run_id, taskId: task.id };
  });

  // Resolve the CONFIRM_SUBMIT waitpoint and re-queue the task.
  await runWithTenant(user.id, async () => {
    const waitpoint = await prisma.waitpoint.findFirst({
      where: { job_key: jobId, kind: 'CONFIRM_SUBMIT', status: 'OPEN' },
      orderBy: { created_at: 'desc' },
    });
    if (!waitpoint) {
      console.log('No OPEN CONFIRM_SUBMIT waitpoint found; the task may already be resolved or was never paused.');
      return;
    }
    await resolveWaitpoint({ id: waitpoint.id, resolution: { confirmed: true, mode: 'full_autopilot_run' } });
    await prisma.applyTask.updateMany({
      where: { id: taskId, status: 'BLOCKED_HUMAN' },
      data: {
        status: 'QUEUED',
        phase: 'WAITPOINT_CONFIRM_SUBMIT_RESOLVED',
        next_attempt_at: new Date(),
        lease_until: null,
        worker_id: null,
        last_error: null,
      },
    });
  });

  const logPath = '/tmp/worker-confirm-submit.log';
  const pid = await startWorker(logPath);
  const task = await waitForTerminal(taskId);
  await stopWorker(pid);

  const run = await runAsOperator(() => prisma.applyRun.findUnique({ where: { id: runId }, select: { status: true, submitted_count: true, unverified_count: true, blocked_count: true, failed_count: true } }));
  const costs = await runAsOperator(() => prisma.runCost.aggregate({
    where: { user_id: user.id, run_id: runId },
    _sum: { usd: true },
  }));

  console.log('--- CONFIRM_SUBMIT RESUMED ---');
  console.log(`User: ${USER_EMAIL}`);
  console.log(`Job: ${jobId}`);
  console.log(`Run: ${runId}`);
  console.log(`Task: ${taskId}`);
  console.log(`Task status: ${task?.status ?? 'UNKNOWN'}`);
  console.log(`Task phase: ${task?.phase ?? ''}`);
  console.log(`Task lastError: ${task?.last_error ?? ''}`);
  console.log(`Run status: ${run?.status ?? 'UNKNOWN'}`);
  console.log(`Run counts: submitted=${run?.submitted_count} unverified=${run?.unverified_count} blocked=${run?.blocked_count} failed=${run?.failed_count}`);
  console.log(`Total cost: $${(costs._sum.usd ?? 0).toFixed(6)}`);
  console.log(`Worker log: ${logPath}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
