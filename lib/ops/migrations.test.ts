import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const repo = path.resolve(import.meta.dirname, '../..');
const runner = path.join(repo, 'mac-app/apply-sqlite-migrations.mjs');
const sqlite = '/usr/bin/sqlite3';

function run(database: string, migrations: string) {
  return spawnSync(process.execPath, [runner, database, migrations], {
    encoding: 'utf8',
    env: { ...process.env, SQLITE3: sqlite, NEXUS_RELEASE_ID: 'migration-test' },
  });
}

function query(database: string, sql: string) {
  const result = spawnSync(sqlite, [database, '-batch', '-bail', sql], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('SQLite migration ledger seals checksums and rejects changed history', {
  skip: !fs.existsSync(sqlite),
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-migrations-'));
  const migrations = path.join(directory, 'migrations');
  const database = path.join(directory, 'nexus.db');
  try {
    fs.cpSync(path.join(repo, 'prisma/sqlite-migrations'), migrations, { recursive: true });
    const first = run(database, migrations);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(
      query(database, 'SELECT MIN(length(checksum)) FROM "_nexus_local_migrations";'),
      '64',
    );

    const baseline = path.join(migrations, '000_baseline_schema.sql');
    fs.appendFileSync(baseline, '\n-- immutable history tamper\n');
    const second = run(database, migrations);
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /MIGRATION_CHECKSUM_MISMATCH:000_baseline_schema\.sql/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('failed migration and ledger write roll back together', {
  skip: !fs.existsSync(sqlite),
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-migration-atomic-'));
  const migrations = path.join(directory, 'migrations');
  const database = path.join(directory, 'nexus.db');
  try {
    fs.cpSync(path.join(repo, 'prisma/sqlite-migrations'), migrations, { recursive: true });
    assert.equal(run(database, migrations).status, 0);
    fs.writeFileSync(
      path.join(migrations, '999_fault_injection.sql'),
      'CREATE TABLE "MustRollback" ("id" TEXT PRIMARY KEY);\nSELECT * FROM "missing_table";\n',
    );
    const failed = run(database, migrations);
    assert.notEqual(failed.status, 0);
    assert.equal(
      query(database, 'SELECT COUNT(*) FROM sqlite_master WHERE type="table" AND name="MustRollback";'),
      '0',
    );
    assert.equal(
      query(database, 'SELECT COUNT(*) FROM "_nexus_local_migrations" WHERE name="999_fault_injection.sql";'),
      '0',
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
