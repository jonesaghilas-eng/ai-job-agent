import path from 'node:path';
import os from 'node:os';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient as PostgresClient } from '../generated/postgres/index.js';
import { PrismaClient as SqliteClient } from '../generated/sqlite/index.js';

const postgresUrl = process.env.POSTGRES_SOURCE_URL ?? 'postgresql://nexus:nexus@127.0.0.1:54329/nexus';
const sqlitePath = process.env.SQLITE_TARGET_PATH ?? path.join(os.homedir(), '.nexus-data', 'nexus-v3.db');
const sqliteUrl = `file:${sqlitePath}`;

const source = new PostgresClient({ adapter: new PrismaPg({ connectionString: postgresUrl }) });
const target = new SqliteClient({ adapter: new PrismaBetterSqlite3({ url: sqliteUrl }) });

const models = [
  'user', 'apiKey', 'agentRun', 'job', 'application', 'aiLog', 'jobEvent',
  'deliveryOutbox', 'waitpoint', 'submissionIntent', 'applyRun', 'applyTask',
  'profileNode', 'runCost', 'deadLetter', 'sourceRun', 'nexusLocalMigration',
] as const;

type Delegate = {
  findMany(args?: unknown): Promise<unknown[]>;
  createMany(args: { data: unknown[] }): Promise<{ count: number }>;
  count(): Promise<number>;
};

function delegate(client: object, name: string): Delegate {
  return (client as Record<string, Delegate>)[name];
}

async function main() {
  const before: Record<string, number> = {};
  const after: Record<string, number> = {};

  for (const name of models) {
    const sourceDelegate = delegate(source, name);
    const targetDelegate = delegate(target, name);
    const rows = await sourceDelegate.findMany();
    before[name] = rows.length;
    if (rows.length > 0) await targetDelegate.createMany({ data: rows });
    after[name] = await targetDelegate.count();
    if (after[name] !== before[name]) {
      throw new Error(`${name} count mismatch: postgres=${before[name]} sqlite=${after[name]}`);
    }
  }

  const [appliedJobs, verifiedIntents, activeTasks] = await Promise.all([
    target.job.findMany({ where: { status: 'APPLIED' }, select: { id: true } }),
    target.submissionIntent.findMany({ where: { status: 'VERIFIED' }, select: { job_key: true } }),
    target.applyTask.findMany({
      where: { status: { in: ['QUEUED', 'PREPARING', 'BROWSER_RUNNING', 'RETRY_SCHEDULED', 'SUBMIT_UNVERIFIED'] } },
      select: { user_id: true, job_id: true },
    }),
  ]);
  const verifiedJobIds = new Set(verifiedIntents.map((intent) => intent.job_key));
  const falseApplied = appliedJobs.filter((job) => !verifiedJobIds.has(job.id)).length;
  const activeCounts = new Map<string, number>();
  for (const task of activeTasks) {
    const key = `${task.user_id}\u0000${task.job_id}`;
    activeCounts.set(key, (activeCounts.get(key) ?? 0) + 1);
  }
  const duplicateActive = [...activeCounts.values()].filter((count) => count > 1).length;

  if (falseApplied > 0 || duplicateActive > 0) {
    throw new Error(`integrity audit failed: falseApplied=${falseApplied}, duplicateActive=${duplicateActive}`);
  }

  process.stdout.write(`${JSON.stringify({ ok: true, sqlitePath, before, after, falseApplied, duplicateActive }, null, 2)}\n`);
}

main()
  .finally(async () => { await source.$disconnect(); await target.$disconnect(); })
  .catch((error) => { console.error(error); process.exitCode = 1; });
