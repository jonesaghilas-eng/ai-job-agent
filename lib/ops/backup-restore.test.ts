import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const repo = path.resolve(import.meta.dirname, '../..');
const sqlite = '/usr/bin/sqlite3';

function run(command: string, args: string[], env: Record<string, string>) {
  return spawnSync(command, args, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('backup is checksummed, drilled, and explicitly restorable while paused', {
  skip: !fs.existsSync(sqlite),
}, () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-backup-'));
  try {
    const database = path.join(state, 'nexus-v3.db');
    const migrate = run(process.execPath, [
      path.join(repo, 'mac-app/apply-sqlite-migrations.mjs'),
      database,
      path.join(repo, 'prisma/sqlite-migrations'),
    ], { NEXUS_RELEASE_ID: 'backup-test' });
    assert.equal(migrate.status, 0, migrate.stderr);

    const staleLock = path.join(state, 'backups/sqlite/.backup.lock');
    fs.mkdirSync(staleLock, { recursive: true });
    fs.writeFileSync(path.join(staleLock, 'pid'), '99999999\n');
    const backup = run(path.join(repo, 'mac-app/backup-local-data.sh'), [], {
      NEXUS_REPO: repo,
      NEXUS_STATE_DIR: state,
      NEXUS_RELEASE_ID: 'backup-test',
    });
    assert.equal(backup.status, 0, backup.stderr);
    const backupPath = backup.stdout.trim();
    assert.ok(fs.existsSync(`${backupPath}.sha256`));
    const manifest = JSON.parse(fs.readFileSync(`${backupPath}.manifest.json`, 'utf8')) as {
      formatVersion: number;
      schemaVersion: string;
      schemaHash: string;
      restoreDrillRtoSeconds: number;
    };
    assert.equal(manifest.formatVersion, 2);
    assert.match(manifest.schemaVersion, /^\d{3}_.+\.sql$/);
    assert.match(manifest.schemaHash, /^[a-f0-9]{64}$/);
    assert.ok(manifest.restoreDrillRtoSeconds >= 0);

    const refused = run(path.join(repo, 'mac-app/restore-local-data.sh'), ['--restore', backupPath], {
      NEXUS_REPO: repo,
      NEXUS_STATE_DIR: state,
      NEXUS_DATABASE_PATH: path.join(state, 'restored.db'),
    });
    assert.equal(refused.status, 77);

    fs.writeFileSync(path.join(state, 'paused'), 'test\n', { mode: 0o600 });
    const restoredPath = path.join(state, 'restored.db');
    const restored = run(path.join(repo, 'mac-app/restore-local-data.sh'), ['--restore', backupPath], {
      NEXUS_REPO: repo,
      NEXUS_STATE_DIR: state,
      NEXUS_DATABASE_PATH: restoredPath,
      NEXUS_RESTORE_CONFIRMED: 'YES',
      NEXUS_LOCAL_PORT: '65431',
    });
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(
      run(sqlite, [restoredPath, 'PRAGMA integrity_check;'], {}).stdout.trim(),
      'ok',
    );
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('restore drill rejects a backup whose bytes no longer match its checksum', {
  skip: !fs.existsSync(sqlite),
}, () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-backup-tamper-'));
  try {
    const database = path.join(state, 'nexus-v3.db');
    assert.equal(run(process.execPath, [
      path.join(repo, 'mac-app/apply-sqlite-migrations.mjs'),
      database,
      path.join(repo, 'prisma/sqlite-migrations'),
    ], { NEXUS_RELEASE_ID: 'backup-test' }).status, 0);
    const backup = run(path.join(repo, 'mac-app/backup-local-data.sh'), [], {
      NEXUS_REPO: repo,
      NEXUS_STATE_DIR: state,
    });
    assert.equal(backup.status, 0, backup.stderr);
    const backupPath = backup.stdout.trim();
    fs.appendFileSync(backupPath, 'tamper');
    const drill = run(path.join(repo, 'mac-app/restore-local-data.sh'), ['--drill', backupPath], {
      NEXUS_REPO: repo,
      NEXUS_STATE_DIR: state,
    });
    assert.notEqual(drill.status, 0);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('restore drill rejects backup metadata that no longer binds to its database', {
  skip: !fs.existsSync(sqlite),
}, () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-backup-manifest-tamper-'));
  try {
    const database = path.join(state, 'nexus-v3.db');
    assert.equal(run(process.execPath, [
      path.join(repo, 'mac-app/apply-sqlite-migrations.mjs'),
      database,
      path.join(repo, 'prisma/sqlite-migrations'),
    ], { NEXUS_RELEASE_ID: 'backup-test' }).status, 0);
    const backup = run(path.join(repo, 'mac-app/backup-local-data.sh'), [], {
      NEXUS_REPO: repo,
      NEXUS_STATE_DIR: state,
    });
    assert.equal(backup.status, 0, backup.stderr);
    const backupPath = backup.stdout.trim();
    const manifestPath = `${backupPath}.manifest.json`;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    manifest.schemaHash = '0'.repeat(64);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const drill = run(path.join(repo, 'mac-app/restore-local-data.sh'), ['--drill', backupPath], {
      NEXUS_REPO: repo,
      NEXUS_STATE_DIR: state,
    });
    assert.notEqual(drill.status, 0);
    assert.match(drill.stderr, /Backup manifest validation failed: schema identity mismatch/);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('backup rejects an unsealed migration ledger without retaining a partial set', {
  skip: !fs.existsSync(sqlite),
}, () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-backup-ledger-'));
  try {
    const database = path.join(state, 'nexus-v3.db');
    const migrate = run(process.execPath, [
      path.join(repo, 'mac-app/apply-sqlite-migrations.mjs'),
      database,
      path.join(repo, 'prisma/sqlite-migrations'),
    ], { NEXUS_RELEASE_ID: 'backup-test' });
    assert.equal(migrate.status, 0, migrate.stderr || migrate.stdout);
    assert.equal(
      run(sqlite, [
        database,
        'UPDATE "_nexus_local_migrations" SET checksum = "" WHERE name = (SELECT MIN(name) FROM "_nexus_local_migrations");',
      ], {}).status,
      0,
    );

    const backup = run(path.join(repo, 'mac-app/backup-local-data.sh'), [], {
      NEXUS_REPO: repo,
      NEXUS_STATE_DIR: state,
    });
    assert.notEqual(backup.status, 0);
    assert.match(backup.stderr, /unsealed migration checksum/);
    const destination = path.join(state, 'backups/sqlite');
    assert.deepEqual(
      fs.readdirSync(destination).filter((name) => /^nexus-v3-.*\.db(?:\.|$)/.test(name)),
      [],
    );
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});
