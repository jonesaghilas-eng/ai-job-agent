/**
 * G8 — Exactly one real application.
 * Usage: NEXUS_ALLOW_LIVE_DB_TESTS=1 USER_EMAIL=jones.aghilas@gmail.com \
 *        JOB_ID=be78771e-afb0-4ad0-89da-8717606ac25e npx tsx scripts/run-g8.ts
 */

import { spawn, execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { requireLiveDatabaseTestOptIn } from './live-db-test-guard';

const DB_URL = process.env.DATABASE_URL ?? `file:${os.homedir()}/.nexus-data/nexus-v3.db`;
requireLiveDatabaseTestOptIn('run-g8', DB_URL);
process.env.DATABASE_URL = DB_URL;

const USER_EMAIL = process.env.USER_EMAIL ?? 'test@example.com';
const JOB_ID = process.env.JOB_ID;

const REPO_ROOT = '/Users/zina/ai-job-agent';
const WORKER_DIR = `${REPO_ROOT}/worker`;

async function loadDependencies() {
  return {
    prisma: (await import('../lib/db')).prisma,
    createApplyRun: (await import('../lib/apply/run')).createApplyRun,
    TERMINAL: (await import('../lib/apply/run')).TERMINAL,
    runWithTenant: (await import('../lib/tenant')).runWithTenant,
    runAsOperator: (await import('../lib/tenant')).runAsOperator,
  };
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
loadKeychainSecrets();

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
  const deps = await loadDependencies();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = await deps.runAsOperator(() =>
      deps.prisma.applyTask.findUnique({ where: { id: taskId }, select: { status: true, phase: true, last_error: true } }),
    );
    if (task && deps.TERMINAL.has(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  return await deps.runAsOperator(() =>
    deps.prisma.applyTask.findUnique({ where: { id: taskId }, select: { status: true, phase: true, last_error: true } }),
  );
}

async function main() {
  const deps = await loadDependencies();
  const user = await deps.runAsOperator(() => deps.prisma.user.findUnique({ where: { email: USER_EMAIL } }));
  if (!user) throw new Error(`User ${USER_EMAIL} not found`);
  const job = await deps.runAsOperator(() => deps.prisma.job.findUnique({ where: { id: JOB_ID, user_id: user.id } }));
  if (!job) throw new Error(`Job ${JOB_ID} not found for user`);

  const { run } = await deps.runWithTenant(user.id, async () => {
    const result = await deps.createApplyRun({ user, jobIds: [job.id], mode: 'FULL_AUTOPILOT' });
    return { run: result.run };
  });

  // createApplyRun skips jobs that already have an active task. Re-use the
  // existing task so the worker can pick it up without creating a duplicate.
  const task = await deps.runAsOperator(() =>
    deps.prisma.applyTask.findFirst({
      where: { user_id: user.id, job_id: job.id, status: { notIn: [...deps.TERMINAL] } },
      orderBy: { created_at: 'desc' },
    }),
  );
  if (!task) throw new Error('No active apply task found for job; create a new task or requeue the terminal one');

  // Attach the existing task to the new run so reporting is consistent.
  await deps.runAsOperator(() =>
    deps.prisma.applyTask.update({
      where: { id: task.id },
      data: { apply_run_id: run.id },
    }),
  );

  const taskId = task.id;

  const logPath = '/tmp/worker-g8.log';
  const pid = await startWorker(logPath);
  const finalTask = await waitForTerminal(taskId);
  await stopWorker(pid);

  const runStatus = await deps.runAsOperator(() => deps.prisma.applyRun.findUnique({ where: { id: run.id }, select: { status: true, submitted_count: true, unverified_count: true, blocked_count: true, failed_count: true } }));
  const costs = await deps.runAsOperator(() => deps.prisma.runCost.aggregate({ where: { user_id: user.id, run_id: run.id }, _sum: { usd: true } }));

  const intents = await deps.runAsOperator(() => deps.prisma.submissionIntent.findMany({
    where: { job_key: job.id },
    orderBy: { created_at: 'desc' },
    take: 3,
    select: { id: true, status: true, mode: true, external_ref: true, last_error: true, created_at: true },
  }));

  console.log('--- G8 REAL APPLICATION ---');
  console.log(`User: ${USER_EMAIL}`);
  console.log(`Job: ${job.id} — ${job.title} @ ${job.company}`);
  console.log(`Apply target: ${job.apply_target}`);
  console.log(`Run: ${run.id}`);
  console.log(`Task: ${taskId}`);
  console.log(`Task status: ${finalTask?.status ?? 'UNKNOWN'}`);
  console.log(`Task phase: ${finalTask?.phase ?? ''}`);
  console.log(`Task lastError: ${finalTask?.last_error ?? ''}`);
  console.log(`Run status: ${runStatus?.status ?? 'UNKNOWN'}`);
  console.log(`Run counts: submitted=${runStatus?.submitted_count} unverified=${runStatus?.unverified_count} blocked=${runStatus?.blocked_count} failed=${runStatus?.failed_count}`);
  console.log(`Total cost: $${(costs._sum.usd ?? 0).toFixed(6)}`);
  console.log('Submission intents:', JSON.stringify(intents, null, 2));
  console.log(`Worker log: ${logPath}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
