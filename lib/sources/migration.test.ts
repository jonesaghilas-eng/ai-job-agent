import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const REPO = process.cwd();
const MIGRATION_SCRIPT = path.join(REPO, 'mac-app', 'apply-local-migrations.sh');

function sqlite(dbPath: string, sql: string): string {
  return execFileSync('/usr/bin/sqlite3', [dbPath, sql], { encoding: 'utf8' }).trim();
}

test('source resilience migration persists cursors and guarded circuit state', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nexus-source-state-'));
  const dbPath = path.join(dir, 'nexus.db');
  try {
    execFileSync('/bin/bash', [MIGRATION_SCRIPT], {
      env: { ...process.env, DATABASE_URL: `file:${dbPath}` },
      stdio: 'pipe',
    });
    const migrations = sqlite(dbPath, 'SELECT name FROM "_nexus_local_migrations" ORDER BY name;');
    assert.match(migrations, /012_source_resilience\.sql/);

    const sourceRunColumns = sqlite(dbPath, 'SELECT name FROM pragma_table_info("SourceRun") ORDER BY cid;');
    assert.match(sourceRunColumns, /health/);
    assert.match(sourceRunColumns, /error_code/);
    assert.match(sourceRunColumns, /next_cursor/);

    sqlite(dbPath, `INSERT INTO "SourceCursorState" (
      id, user_id, source, scope_id, query_key, cursor, exhausted, created_at, updated_at
    ) VALUES (
      'cursor-1', 'user-1', 'platsbanken', 'run-1', 'query-1', NULL, false,
      CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    );`);
    assert.throws(
      () => sqlite(dbPath, `INSERT INTO "SourceCursorState" (
        id, user_id, source, scope_id, query_key, cursor, exhausted, created_at, updated_at
      ) VALUES (
        'cursor-2', 'user-1', 'platsbanken', 'run-1', 'query-1', NULL, false,
        CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );`),
      /UNIQUE constraint failed/,
    );

    const firstCommit = sqlite(dbPath, `UPDATE "SourceCursorState"
      SET cursor='20', updated_at=CURRENT_TIMESTAMP
      WHERE id='cursor-1' AND cursor IS NULL;
      SELECT changes();`);
    const staleCommit = sqlite(dbPath, `UPDATE "SourceCursorState"
      SET cursor='40', updated_at=CURRENT_TIMESTAMP
      WHERE id='cursor-1' AND cursor IS NULL;
      SELECT changes();`);
    assert.equal(firstCommit, '1');
    assert.equal(staleCommit, '0');
    assert.equal(sqlite(dbPath, 'SELECT cursor FROM "SourceCursorState" WHERE id="cursor-1";'), '20');

    assert.throws(
      () => sqlite(dbPath, `INSERT INTO "SourceCircuitState" (
        id, user_id, source, state, consecutive_failures, created_at, updated_at
      ) VALUES (
        'circuit-1', 'user-1', 'platsbanken', 'BROKEN', 0,
        CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );`),
      /CHECK constraint failed/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
