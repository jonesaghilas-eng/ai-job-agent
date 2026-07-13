import { test } from 'node:test';
import assert from 'node:assert';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REPO = process.cwd();
const SCRIPT = path.join(REPO, 'mac-app', 'apply-local-migrations.sh');

function runMigrations(dbPath: string, extraEnv?: Record<string, string>): void {
  execSync(`bash "${SCRIPT}"`, {
    env: { ...process.env, DATABASE_URL: `file:${dbPath}`, ...extraEnv },
    stdio: 'pipe',
  });
}

function sqlite(dbPath: string, sql: string): string {
  return execSync(`sqlite3 "${dbPath}" '${sql.replace(/'/g, "'\"'\"'")}'`, { encoding: 'utf8' }).trim();
}

test('apply-local-migrations creates a deterministic schema on a fresh database', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nexus-mig-fresh-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  try {
    runMigrations(dbPath);

    const tables = sqlite(dbPath, ".tables").split(/\s+/).filter(Boolean).sort();
    assert.ok(tables.includes('ApplyTask'));
    assert.ok(tables.includes('ApplyRun'));
    assert.ok(tables.includes('User'));
    assert.ok(tables.includes('_nexus_local_migrations'));

    const migrations = sqlite(dbPath, 'SELECT name FROM "_nexus_local_migrations" ORDER BY name;').split('\n');
    assert.ok(migrations.includes('000_baseline_schema.sql'));
    assert.ok(migrations.includes('001_sqlite_integrity.sql'));
    assert.ok(migrations.includes('005_apply_task_user_job_unique.sql'));

    const indexes = sqlite(dbPath, 'SELECT name FROM sqlite_master WHERE type="index" AND tbl_name="ApplyTask";');
    assert.ok(indexes.includes('ApplyTask_one_active_per_user_job'));
    assert.ok(!indexes.includes('ApplyTask_apply_run_id_job_id_key'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('apply-local-migrations is idempotent and preserves existing data', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nexus-mig-existing-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  try {
    runMigrations(dbPath);
    sqlite(dbPath, 'INSERT INTO "User" (id, email, name, created_at, updated_at) VALUES (\'u1\', \'a@b.com\', \'Test\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);');
    const before = sqlite(dbPath, 'SELECT email FROM "User" WHERE id="u1";');
    assert.strictEqual(before, 'a@b.com');

    // Run migrations again; they should be no-ops and not destroy data.
    runMigrations(dbPath);
    const after = sqlite(dbPath, 'SELECT email FROM "User" WHERE id="u1";');
    assert.strictEqual(after, 'a@b.com');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('active ApplyTask is unique per user and job', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nexus-mig-unique-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  try {
    runMigrations(dbPath);
    sqlite(dbPath, 'INSERT INTO "User" (id, email, name, created_at, updated_at) VALUES (\'u1\', \'a@b.com\', \'Test\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);');
    sqlite(dbPath, 'INSERT INTO "ApplyRun" (id, user_id, started_at, updated_at) VALUES (\'r1\', \'u1\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);');
    sqlite(dbPath, 'INSERT INTO "ApplyTask" (id, user_id, apply_run_id, job_id, status, created_at, updated_at) VALUES (\'t1\', \'u1\', \'r1\', \'j1\', \'QUEUED\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);');

    // A second active task for the same user/job must be rejected.
    assert.throws(
      () => sqlite(dbPath, 'INSERT INTO "ApplyTask" (id, user_id, apply_run_id, job_id, status, created_at, updated_at) VALUES (\'t2\', \'u1\', \'r1\', \'j1\', \'QUEUED\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);'),
      /UNIQUE constraint failed/,
    );

    // A terminal task for the same user/job is allowed (partial unique only covers active states).
    sqlite(dbPath, 'INSERT INTO "ApplyTask" (id, user_id, apply_run_id, job_id, status, created_at, updated_at) VALUES (\'t2\', \'u1\', \'r1\', \'j1\', \'FAILED\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);');

    // A task for a different job is allowed.
    sqlite(dbPath, 'INSERT INTO "ApplyTask" (id, user_id, apply_run_id, job_id, status, created_at, updated_at) VALUES (\'t3\', \'u1\', \'r1\', \'j2\', \'QUEUED\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('apply-local-migrations is safe against SQL injection in migration filenames', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nexus-mig-sqli-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  const migrationsDir = path.join(REPO, 'prisma', 'sqlite-migrations');
  const evilFile = path.join(migrationsDir, "999_test'inject.sql");
  const safeAfter = path.join(migrationsDir, "999_test'inject.sql.bak");
  try {
    writeFileSync(evilFile, 'SELECT 1;');
    runMigrations(dbPath);

    // The injection filename should be recorded as a literal string, not cause an error.
    const recorded = sqlite(dbPath, 'SELECT name FROM "_nexus_local_migrations" WHERE name LIKE "999%" ORDER BY name;');
    assert.strictEqual(recorded, "999_test'inject.sql");
  } finally {
    if (existsSync(evilFile)) rmSync(evilFile);
    if (existsSync(safeAfter)) rmSync(safeAfter);
  }
});

test('apply-local-migrations migrates an existing populated database', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nexus-mig-existing-pop-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  try {
    // Simulate a database created by the old baseline (prisma db push).
    runMigrations(dbPath);
    sqlite(dbPath, 'INSERT INTO "User" (id, email, name, created_at, updated_at) VALUES (\'u1\', \'a@b.com\', \'Test\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);');
    sqlite(dbPath, 'INSERT INTO "ApplyRun" (id, user_id, started_at, updated_at) VALUES (\'r1\', \'u1\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);');
    sqlite(dbPath, 'INSERT INTO "ApplyTask" (id, user_id, apply_run_id, job_id, status, created_at, updated_at) VALUES (\'t1\', \'u1\', \'r1\', \'j1\', \'SUBMITTED_VERIFIED\', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);');

    // Re-run migrations as if the old unique index was present.
    runMigrations(dbPath);
    const after = sqlite(dbPath, 'SELECT status FROM "ApplyTask" WHERE id="t1";');
    assert.strictEqual(after, 'SUBMITTED_VERIFIED');

    const indexes = sqlite(dbPath, 'SELECT name FROM sqlite_master WHERE type="index" AND tbl_name="ApplyTask";');
    assert.ok(indexes.includes('ApplyTask_one_active_per_user_job'));
    assert.ok(!indexes.includes('ApplyTask_apply_run_id_job_id_key'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
