import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { assertDisposableTestDatabase } from './live-db-test-guard';
import { assertExampleUser } from '../lib/scenario-runner-safety';

const _APP_URL = 'http://127.0.0.1:3210';
void _APP_URL;
const PORTAL_URL = process.env.PORTAL_URL ?? 'http://localhost:3999';
const REPO_ROOT = '/Users/zina/ai-job-agent';
const WORKER_DIR = `${REPO_ROOT}/worker`;
// A caller may provide a disposable migrated SQLite file for local scenario
// validation. The production-local default remains guarded below.
const DB_URL = process.env.DATABASE_URL ?? `file:${os.homedir()}/.nexus-data/nexus-v3.db`;

// Isolated scenario runner must not run against the real desktop database.
assertDisposableTestDatabase('run-scenarios', DB_URL);
assertExampleUser(process.env.NEXUS_LOCAL_USER_EMAIL ?? 'test@example.com', 'run-scenarios');
process.env.DATABASE_URL = DB_URL;

// Do not import the Prisma singleton (or code that can use encryption secrets)
// before the database target has passed the explicit live-DB guard. ES module
// imports are evaluated before this file's body, so static imports here would
// otherwise initialize the default real database before the guard runs.
let prisma: typeof import('../lib/db').prisma;
let createApplyRun: typeof import('../lib/apply/run').createApplyRun;
let TERMINAL: typeof import('../lib/apply/run').TERMINAL;
let runWithTenant: typeof import('../lib/tenant').runWithTenant;
let runAsOperator: typeof import('../lib/tenant').runAsOperator;
let setOperator: typeof import('../lib/tenant').setOperator;
let encryptSecret: typeof import('../lib/crypto').encryptSecret;
let maskSecret: typeof import('../lib/crypto').maskSecret;
let APPLY_ACCOUNT_PASSWORD_PROVIDER: typeof import('../lib/apply-account').APPLY_ACCOUNT_PASSWORD_PROVIDER;

async function loadScenarioDependencies() {
  ({ prisma } = await import('../lib/db'));
  ({ createApplyRun, TERMINAL } = await import('../lib/apply/run'));
  ({ runWithTenant, runAsOperator, setOperator } = await import('../lib/tenant'));
  ({ encryptSecret, maskSecret } = await import('../lib/crypto'));
  ({ APPLY_ACCOUNT_PASSWORD_PROVIDER } = await import('../lib/apply-account'));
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

const workerEnv = process.env.NEXUS_ISOLATED_RUNTIME === 'true'
  ? {}
  : parseEnv(`${WORKER_DIR}/.env`);

async function ensureTestApplyPassword(userId: string) {
  const ciphertext = encryptSecret('password');
  const masked = maskSecret('password');
  const existing = await prisma.apiKey.findFirst({
    where: { user_id: userId, provider: APPLY_ACCOUNT_PASSWORD_PROVIDER, is_active: true },
    orderBy: { created_at: 'desc' },
  });
  if (existing) {
    await prisma.apiKey.update({
      where: { id: existing.id },
      data: { ciphertext, masked, is_active: true },
    });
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

const allScenarios = [
  'missing-fields',
  'slow-loading',
  'dom-changes',
  'upload-fail',
  'network',
  'captcha',
  'mfa',
];

const autonomous = process.env.NEXUS_MATRIX_AUTONOMOUS === 'true';
const scenarios = process.env.SCENARIO
  ? [process.env.SCENARIO]
  : allScenarios;

interface ExpectedOutcome {
  taskStatus: string;
  taskPhase: string;
  runStatus: string;
}

const EXPECTED_OUTCOMES: Record<string, ExpectedOutcome> = autonomous
  ? {
      'missing-fields': { taskStatus: 'SUBMITTED_VERIFIED', taskPhase: 'SUBMITTED_VERIFIED', runStatus: 'COMPLETED' },
    }
  : {
      'missing-fields': { taskStatus: 'BLOCKED_HUMAN', taskPhase: 'CONFIRM_SUBMIT', runStatus: 'PAUSED' },
      'slow-loading': { taskStatus: 'BLOCKED_HUMAN', taskPhase: 'CONFIRM_SUBMIT', runStatus: 'PAUSED' },
      'dom-changes': { taskStatus: 'BLOCKED_HUMAN', taskPhase: 'CONFIRM_SUBMIT', runStatus: 'PAUSED' },
      'upload-fail': { taskStatus: 'BLOCKED_HUMAN', taskPhase: 'CONFIRM_SUBMIT', runStatus: 'PAUSED' },
      'network': { taskStatus: 'BLOCKED_HUMAN', taskPhase: 'CONFIRM_SUBMIT', runStatus: 'PAUSED' },
      'captcha': { taskStatus: 'BLOCKED_HUMAN', taskPhase: 'CAPTCHA_HANDOFF', runStatus: 'PAUSED' },
      'mfa': { taskStatus: 'BLOCKED_HUMAN', taskPhase: 'CONFIRM_SUBMIT', runStatus: 'PAUSED' },
    };

async function portalReset() {
  const res = await fetch(`${PORTAL_URL}/admin/inject/reset`, { method: 'POST' });
  await res.text();
}

async function portalInject(scenario: string) {
  const res = await fetch(`${PORTAL_URL}/admin/inject/${scenario}`, { method: 'POST' });
  await res.text();
}

async function portalStatus() {
  const res = await fetch(`${PORTAL_URL}/admin/status`);
  return res.json();
}

async function createJobAndRun(userId: string, scenario: string) {
  return runWithTenant(userId, async () => {
    const unique = randomUUID();
    const job = await prisma.job.create({
      data: {
        title: 'Test Portal Engineer',
        company: 'Nexus Test',
        description: 'Test failure scenario flow.',
        url: `${PORTAL_URL}/apply?scenario=${scenario}&guest=true&unique=${unique}`,
        apply_method: 'FORM',
        apply_target: `${PORTAL_URL}/apply?guest=true`,
        status: 'NEW',
      },
    });
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new Error('User not found');
    const run = await createApplyRun({ user, jobIds: [job.id], mode: 'FULL_AUTOPILOT' });
    const task = run.run.tasks[0];
    if (!task) throw new Error('No task created');
    return { jobId: job.id, runId: run.run.id, taskId: task.id };
  });
}

async function waitForTerminal(taskId: string, timeoutMs = 5 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const task = await runAsOperator(async () => await prisma.applyTask.findUnique({ where: { id: taskId } }));
    if (!task) throw new Error('Task not found');
    if (TERMINAL.has(task.status)) {
      return task;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  const task = await runAsOperator(async () => await prisma.applyTask.findUnique({ where: { id: taskId } }));
  return task;
}

function startWorker(scenario: string, logPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const shell = spawn(
      'bash',
      [
        '-c',
        // Scenario tests are deterministic browser checks. Never inherit a
        // developer's enabled model engines or spend credits from worker/.env.
        `cd ${WORKER_DIR}; NEXUS_LOCAL_MODE=true STAGEHAND_ENABLED=false SKYVERN_ENABLED=false POLL_INTERVAL_MS=5000 nohup node node_modules/tsx/dist/cli.mjs src/index.ts > ${logPath} 2>&1 & echo $!`,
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
  } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 1000));
  // This runner may coexist with the desktop worker. Never use a broad process
  // name/pattern termination here: the child PID returned by startWorker is
  // the only process this test is authorized to stop.
  try {
    process.kill(pid, 'SIGKILL');
  } catch { /* already stopped */ }
}

async function runScenario(scenario: string, userId: string) {
  const logPath = `/tmp/worker-${scenario}.log`;
  await portalReset();
  const { jobId, runId, taskId } = await createJobAndRun(userId, scenario);
  await portalInject(scenario);
  let pid: number | undefined;
  try {
    if (process.env.NEXUS_USE_EXISTING_WORKER !== 'true') {
      pid = await startWorker(scenario, logPath);
    }
    const task = await waitForTerminal(taskId);
    const status = await portalStatus();
    const run = await runAsOperator(async () => await prisma.applyRun.findUnique({ where: { id: runId } }));
    return {
      scenario,
      jobId,
      taskId,
      taskStatus: task?.status ?? 'UNKNOWN',
      taskPhase: task?.phase ?? '',
      taskLastError: task?.last_error ?? '',
      runStatus: run?.status ?? '',
      portalStatus: status,
      logPath,
    };
  } finally {
    if (pid) await stopWorker(pid);
  }
}

async function main() {
  await loadScenarioDependencies();

  const user = await prisma.user.findUnique({ where: { email: 'test@example.com' } });
  if (!user) throw new Error('Test user not found');

  await ensureTestApplyPassword(user.id);

  type ScenarioResult = Awaited<ReturnType<typeof runScenario>>;
  const results: (ScenarioResult | { scenario: string; error: string })[] = [];
  for (const scenario of scenarios) {
    console.log(`\n=== Scenario ${scenario.toUpperCase()} ===`);
    try {
      const result = await runScenario(scenario, user.id);
      results.push(result);
      console.log(`Outcome: task=${result.taskStatus}, run=${result.runStatus}`);
    } catch (e) {
      console.error(`Scenario ${scenario} failed:`, e);
      results.push({ scenario, error: e instanceof Error ? e.message : String(e) });
    }
  }

  console.log('\n=== RESULT TABLE ===');
  console.log('Scenario | Outcome | ApplyTask status | Notes');
  let exitCode = 0;
  for (const r of results) {
    if ('error' in r) {
      console.log(`${r.scenario} | ERROR | - | ${r.error}`);
      exitCode = 1;
      continue;
    }
    const expected = EXPECTED_OUTCOMES[r.scenario];
    const ok = expected && r.taskStatus === expected.taskStatus && r.taskPhase === expected.taskPhase && r.runStatus === expected.runStatus;
    if (!ok) {
      exitCode = 1;
      console.error(`MISMATCH for ${r.scenario}: expected ${JSON.stringify(expected)} got task=${r.taskStatus} phase=${r.taskPhase} run=${r.runStatus}`);
    }
    const portalInjections = JSON.stringify(r.portalStatus?.injections ?? {});
    const notes = `phase=${r.taskPhase}; run=${r.runStatus}; lastError=${r.taskLastError?.slice(0, 120)}; log=${r.logPath}; portalInjections=${portalInjections}`;
    console.log(`${r.scenario} | ${ok ? 'ok' : 'MISMATCH'} | ${r.taskStatus} | ${notes}`);
  }

  await prisma.$disconnect();
  process.exit(exitCode);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
