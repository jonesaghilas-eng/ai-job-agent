#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const [databasePath, migrationsDirectory] = process.argv.slice(2);
if (!databasePath || !migrationsDirectory) {
  console.error('usage: apply-sqlite-migrations.mjs <database> <migration-directory>');
  process.exit(64);
}

const sqlite = process.env.SQLITE3 || '/usr/bin/sqlite3';
const releaseId = process.env.NEXUS_RELEASE_ID || 'unversioned';

function quote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function execute(sql, label) {
  const result = spawnSync(sqlite, [databasePath, '-batch', '-bail'], {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const reason = (result.stderr || result.stdout || `exit ${result.status}`).trim();
    throw new Error(`${label}: ${reason}`);
  }
  return result.stdout.trim();
}

function transactionBody(source) {
  const lines = source.replaceAll('\r\n', '\n').split('\n');
  const significant = lines
    .map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line && !line.startsWith('--'));
  const beginAt = significant.findIndex(({ line }) => /^BEGIN(?:\s+IMMEDIATE)?;$/i.test(line));
  const commitAt = significant.findLastIndex(({ line }) => /^COMMIT;$/i.test(line));
  const onlyConnectionPragmasBefore = significant
    .slice(0, beginAt)
    .every(({ line }) => /^PRAGMA\s+/i.test(line));
  const onlyConnectionPragmasAfter = significant
    .slice(commitAt + 1)
    .every(({ line }) => /^PRAGMA\s+/i.test(line));
  if (beginAt >= 0 && commitAt > beginAt && onlyConnectionPragmasBefore && onlyConnectionPragmasAfter) {
    lines.splice(significant[commitAt].index, 1);
    lines.splice(significant[beginAt].index, 1);
  }
  return lines.join('\n');
}

/**
 * SQLite has no portable `ADD COLUMN IF NOT EXISTS`. A few Nexus releases used
 * `prisma db push` during beta development, so an installed database can
 * already contain a column that a clean checkout still needs to create.
 *
 * Migration files may therefore declare an idempotent preflight directive:
 *   -- nexus:add-column User google_sub TEXT
 *
 * The runner inspects the live schema and injects the required ALTER statement
 * into the same transaction as the migration and ledger insert. Existing
 * columns are left untouched; missing columns remain reproducible in fresh
 * test and release databases.
 */
function expandAddColumnDirectives(source, migrationName) {
  const statements = [];
  for (const line of source.replaceAll('\r\n', '\n').split('\n')) {
    const match = /^\s*--\s*nexus:add-column\s+([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const [, table, column, definition] = match;
    const tableExists = execute(
      `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=${quote(table)};`,
      `inspect table ${table} for ${migrationName}`,
    ) === '1';
    if (!tableExists) {
      throw new Error(`${migrationName}: nexus:add-column references missing table ${table}`);
    }
    const columns = new Set(
      execute(`PRAGMA table_info("${table}");`, `inspect ${table} columns for ${migrationName}`)
        .split('\n')
        .filter(Boolean)
        .map((row) => row.split('|')[1]),
    );
    if (!columns.has(column)) {
      statements.push(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition};`);
    }
  }
  return statements.length > 0 ? `${statements.join('\n')}\n${source}` : source;
}

fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
if (!fs.existsSync(databasePath)) fs.closeSync(fs.openSync(databasePath, 'wx', 0o600));

execute('PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;', 'configure SQLite');
execute(`
CREATE TABLE IF NOT EXISTS "_nexus_local_migrations" (
  "name" TEXT NOT NULL PRIMARY KEY,
  "checksum" TEXT,
  "release_id" TEXT,
  "schema_version" TEXT,
  "applied_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`, 'create migration ledger');

const ledgerColumns = new Set(
  execute('PRAGMA table_info("_nexus_local_migrations");', 'inspect migration ledger')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('|')[1]),
);
for (const [column, type] of [
  ['checksum', 'TEXT'],
  ['release_id', 'TEXT'],
  ['schema_version', 'TEXT'],
]) {
  if (!ledgerColumns.has(column)) {
    execute(`ALTER TABLE "_nexus_local_migrations" ADD COLUMN "${column}" ${type};`, `upgrade ledger ${column}`);
  }
}

const migrations = fs.readdirSync(migrationsDirectory)
  .filter((name) => /^\d{3}_.+\.sql$/.test(name))
  .sort((a, b) => a.localeCompare(b, 'en'));
if (migrations.length === 0) throw new Error('no SQLite migrations found');

let previousSequence = -1;
for (const name of migrations) {
  const sequence = Number(name.slice(0, 3));
  if (!Number.isSafeInteger(sequence) || sequence <= previousSequence) {
    throw new Error(`invalid or duplicate migration sequence: ${name}`);
  }
  previousSequence = sequence;
}

// Reconcile legacy or stale ledger rows before applying anything.
// Empty/unsealed entries that match a packaged migration are sealed.
// Empty/unsealed entries with no packaged migration are removed so they
// cannot later break the backup/restore checksum checks.
const unsealedNames = execute(
  `SELECT "name" FROM "_nexus_local_migrations" WHERE COALESCE("checksum", '') = '' ORDER BY "name";`,
  'read unsealed ledger entries',
).split('\n').filter(Boolean);
for (const unsealedName of unsealedNames) {
  const filename = path.join(migrationsDirectory, unsealedName);
  if (fs.existsSync(filename)) {
    const source = fs.readFileSync(filename, 'utf8');
    const checksum = crypto.createHash('sha256').update(source).digest('hex');
    execute(`
BEGIN IMMEDIATE;
UPDATE "_nexus_local_migrations"
SET "checksum"=${quote(checksum)}, "release_id"=${quote(releaseId)}, "schema_version"=${quote(unsealedName)}
WHERE "name"=${quote(unsealedName)};
COMMIT;
`, `seal legacy ledger ${unsealedName}`);
  } else {
    execute(`
BEGIN IMMEDIATE;
DELETE FROM "_nexus_local_migrations" WHERE "name"=${quote(unsealedName)};
COMMIT;
`, `remove stale ledger ${unsealedName}`);
  }
}

for (const name of migrations) {
  const filename = path.join(migrationsDirectory, name);
  const source = fs.readFileSync(filename, 'utf8');
  const checksum = crypto.createHash('sha256').update(source).digest('hex');
  const existing = execute(
    `SELECT COALESCE("checksum", '') FROM "_nexus_local_migrations" WHERE "name"=${quote(name)};`,
    `read ledger ${name}`,
  );
  if (existing) {
    if (existing !== checksum) {
      throw new Error(`MIGRATION_CHECKSUM_MISMATCH:${name}:recorded=${existing}:packaged=${checksum}`);
    }
    continue;
  }

  const legacyApplied = execute(
    `SELECT COUNT(*) FROM "_nexus_local_migrations" WHERE "name"=${quote(name)} AND COALESCE("checksum", '') = '';`,
    `read legacy ledger ${name}`,
  ) === '1';
  if (legacyApplied) {
    execute(`
BEGIN IMMEDIATE;
UPDATE "_nexus_local_migrations"
SET "checksum"=${quote(checksum)}, "release_id"=${quote(releaseId)}, "schema_version"=${quote(name)}
WHERE "name"=${quote(name)} AND COALESCE("checksum", '') = '';
COMMIT;
`, `seal legacy ledger ${name}`);
    continue;
  }

  // Strip a migration-owned BEGIN/COMMIT before prepending generated ALTER
  // statements; otherwise the prepended statements make transactionBody think
  // the migration contains meaningful work outside its transaction wrapper.
  let body = expandAddColumnDirectives(transactionBody(source), name);
  let foreignKeysOff = false;
  if (/^\s*PRAGMA\s+foreign_keys\s*=\s*OFF\s*;/im.test(body)) {
    foreignKeysOff = true;
    body = body.replace(/^\s*PRAGMA\s+foreign_keys\s*=\s*(?:OFF|ON)\s*;\s*$/gim, '');
  }
  // These connection-level durability settings are established before the
  // transaction and cannot be changed from inside an active transaction.
  body = body.replace(/^\s*PRAGMA\s+(?:journal_mode|synchronous|busy_timeout)\s*=.*;\s*$/gim, '');

  execute(`
PRAGMA busy_timeout=10000;
PRAGMA foreign_keys=${foreignKeysOff ? 'OFF' : 'ON'};
BEGIN IMMEDIATE;
${body}
INSERT INTO "_nexus_local_migrations" ("name", "checksum", "release_id", "schema_version")
VALUES (${quote(name)}, ${quote(checksum)}, ${quote(releaseId)}, ${quote(name)});
COMMIT;
`, `apply migration ${name}`);
}

const quickCheck = execute('PRAGMA quick_check;', 'SQLite quick check');
if (quickCheck !== 'ok') throw new Error(`SQLITE_QUICK_CHECK_FAILED:${quickCheck}`);
const foreignKeyViolations = execute('PRAGMA foreign_key_check;', 'SQLite foreign-key check');
if (foreignKeyViolations) throw new Error(`SQLITE_FOREIGN_KEY_CHECK_FAILED:${foreignKeyViolations}`);

const current = migrations.at(-1);
const recorded = execute(
  'SELECT "name" FROM "_nexus_local_migrations" ORDER BY "name" DESC LIMIT 1;',
  'read current schema version',
);
if (recorded !== current) throw new Error(`SCHEMA_VERSION_MISMATCH:recorded=${recorded}:packaged=${current}`);

process.stdout.write(`${current}\n`);
