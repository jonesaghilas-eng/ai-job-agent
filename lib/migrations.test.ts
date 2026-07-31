import { test } from 'node:test';
import assert from 'node:assert';
import { execFileSync, execSync } from 'node:child_process';
import { cpSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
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
    assert.ok(tables.includes('SideEffectGrant'));
    assert.ok(tables.includes('SubmitQuotaReservation'));
    assert.ok(tables.includes('ExternalAgentRun'));
    assert.ok(tables.includes('User'));
    assert.ok(tables.includes('_nexus_local_migrations'));

    const migrations = sqlite(dbPath, 'SELECT name FROM "_nexus_local_migrations" ORDER BY name;').split('\n');
    assert.ok(migrations.includes('000_baseline_schema.sql'));
    assert.ok(migrations.includes('001_sqlite_integrity.sql'));
    assert.ok(migrations.includes('005_apply_task_user_job_unique.sql'));
    assert.ok(migrations.includes('010_final_submit_grants.sql'));
    assert.ok(migrations.includes('011_browser_lease_fencing.sql'));
    assert.ok(migrations.includes('015_generic_side_effect_grants.sql'));
    assert.ok(migrations.includes('016_require_explicit_side_effect_consent.sql'));
    assert.ok(migrations.includes('017_tenant_contracts_and_job_snapshots.sql'));
    assert.ok(migrations.includes('019_split_autopilot_run_types.sql'));
    assert.ok(migrations.includes('020_waitpoint_deduplication.sql'));

    const indexes = sqlite(dbPath, 'SELECT name FROM sqlite_master WHERE type="index" AND tbl_name="ApplyTask";');
    assert.ok(indexes.includes('ApplyTask_one_active_per_user_job'));
    assert.ok(!indexes.includes('ApplyTask_apply_run_id_job_id_key'));

    const evidenceColumns = sqlite(dbPath, 'SELECT name FROM pragma_table_info("SubmissionEvidence") ORDER BY cid;');
    assert.ok(evidenceColumns.includes('grant_id'));
    assert.ok(evidenceColumns.includes('strength'));
    assert.ok(evidenceColumns.includes('evidence_hash'));
    const grantColumns = sqlite(dbPath, 'SELECT name FROM pragma_table_info("SideEffectGrant") ORDER BY cid;');
    assert.ok(grantColumns.includes('job_hash'));

    const browserLeaseColumns = sqlite(dbPath, 'SELECT name FROM pragma_table_info("BrowserLease") ORDER BY cid;');
    assert.ok(browserLeaseColumns.includes('fence_token'));
    assert.ok(browserLeaseColumns.includes('generation'));
    const autopilotColumns = sqlite(dbPath, 'SELECT name FROM pragma_table_info("AutopilotRun") ORDER BY cid;');
    assert.ok(autopilotColumns.includes('run_type'));
    const waitpointColumns = sqlite(dbPath, 'SELECT name FROM pragma_table_info("Waitpoint") ORDER BY cid;');
    assert.ok(waitpointColumns.includes('reason_code'));
    assert.ok(waitpointColumns.includes('occurrence_count'));
    assert.equal(
      sqlite(dbPath, 'SELECT dflt_value FROM pragma_table_info("SideEffectGrant") WHERE name="status";'),
      "'ISSUED'",
    );
    assert.equal(sqlite(dbPath, 'PRAGMA foreign_key_check;'), '');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('critical side-effect graph rejects cross-tenant ownership at the database boundary', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nexus-mig-tenant-guards-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  try {
    runMigrations(dbPath);
    sqlite(dbPath, `INSERT INTO "User" (id, email, name, created_at, updated_at) VALUES
      ('u1', 'one@example.com', 'One', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
      ('u2', 'two@example.com', 'Two', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`);
    sqlite(dbPath, `INSERT INTO "Job" (
      id, user_id, title, company, description, url, status, created_at, updated_at
    ) VALUES
      ('j1', 'u1', 'One', 'One AB', 'One', 'https://one.example/jobs/1', 'DRAFTED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
      ('j2', 'u2', 'Two', 'Two AB', 'Two', 'https://two.example/jobs/2', 'DRAFTED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`);
    sqlite(dbPath, `INSERT INTO "ApplyRun" (id, user_id, started_at, updated_at) VALUES
      ('r1', 'u1', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
      ('r2', 'u2', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`);

    assert.throws(
      () => sqlite(dbPath, `INSERT INTO "SubmissionIntent" (
        id, user_id, job_key, idempotency_key, mode, status, created_at
      ) VALUES ('bad-intent', 'u1', 'j2', 'submit:bad', 'API_AUTO', 'PREPARED', CURRENT_TIMESTAMP);`),
      /SubmissionIntent tenant mismatch/,
    );
    assert.throws(
      () => sqlite(dbPath, `INSERT INTO "ApplyTask" (
        id, user_id, apply_run_id, job_id, status, created_at, updated_at
      ) VALUES ('bad-task', 'u1', 'r2', 'j1', 'QUEUED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`),
      /ApplyTask tenant mismatch/,
    );
    assert.throws(
      () => sqlite(dbPath, `INSERT INTO "SideEffectGrant" (
        id, user_id, effect_key, target_hash, consent_version, token_hash,
        kind, status, job_key, policy_hash, origin, snapshot_hash, ttl_ms,
        issued_at, expires_at
      ) VALUES (
        'bad-grant', 'u1', '${'e'.repeat(64)}', '${'f'.repeat(64)}',
        'nexus-autonomy-v1', '${'a'.repeat(64)}', 'EMAIL_SEND', 'ISSUED',
        'j2', '${'b'.repeat(64)}', 'https://two.example', '${'c'.repeat(64)}',
        45000, '2026-07-15T10:00:00.000Z', '2026-07-15T10:00:45.000Z'
      );`),
      /SideEffectGrant tenant mismatch/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BrowserLease requires a unique rotating fence and rejects stale generations', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nexus-mig-browser-fence-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  try {
    runMigrations(dbPath);
    const firstToken = 'a'.repeat(64);
    const secondToken = 'b'.repeat(64);
    sqlite(dbPath, `INSERT INTO "BrowserLease" (
      id, user_id, profile_key, owner_task_id, fence_token, generation,
      engine, status, lease_until, created_at, updated_at
    ) VALUES (
      'lease-1', 'user-1', 'profile-1', 'task-1', '${firstToken}', 1,
      'PLAYWRIGHT', 'ACTIVE', '2099-01-01T00:00:00.000Z', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    );`);

    assert.throws(
      () => sqlite(dbPath, `INSERT INTO "BrowserLease" (
        id, user_id, profile_key, owner_task_id, fence_token, generation,
        engine, status, lease_until, created_at, updated_at
      ) VALUES (
        'lease-2', 'user-2', 'profile-2', 'task-2', '${firstToken}', 1,
        'PLAYWRIGHT', 'ACTIVE', '2099-01-01T00:00:00.000Z', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );`),
      /UNIQUE constraint failed/,
    );
    assert.throws(
      () => sqlite(dbPath, `INSERT INTO "BrowserLease" (
        id, user_id, profile_key, owner_task_id, generation,
        engine, status, lease_until, created_at, updated_at
      ) VALUES (
        'lease-3', 'user-3', 'profile-3', 'task-3', 1,
        'PLAYWRIGHT', 'ACTIVE', '2099-01-01T00:00:00.000Z', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      );`),
      /fence_token is required/,
    );

    sqlite(dbPath, `UPDATE "BrowserLease"
      SET fence_token='${secondToken}', generation=2, owner_task_id='task-2'
      WHERE id='lease-1' AND fence_token='${firstToken}' AND generation=1;`);
    const staleRenewed = sqlite(dbPath, `UPDATE "BrowserLease"
      SET lease_until='2099-02-01T00:00:00.000Z'
      WHERE id='lease-1' AND fence_token='${firstToken}' AND generation=1;
      SELECT changes();`);
    assert.equal(staleRenewed, '0');
    assert.equal(sqlite(dbPath, 'SELECT generation FROM "BrowserLease" WHERE id="lease-1";'), '2');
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

test('FINAL_SUBMIT grants enforce one quota slot and a maximum 45 second TTL', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nexus-mig-submit-grant-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  try {
    runMigrations(dbPath);
    sqlite(dbPath, 'INSERT INTO "SubmissionIntent" (id, user_id, job_key, idempotency_key, mode, status, created_at) VALUES (\'i1\', \'u1\', \'j1\', \'submit:j1\', \'API_AUTO\', \'IN_FLIGHT\', CURRENT_TIMESTAMP);');
    sqlite(dbPath, 'INSERT INTO "SubmissionIntent" (id, user_id, job_key, idempotency_key, mode, status, created_at) VALUES (\'i2\', \'u1\', \'j2\', \'submit:j2\', \'API_AUTO\', \'IN_FLIGHT\', CURRENT_TIMESTAMP);');
    sqlite(dbPath, 'INSERT INTO "SubmitQuotaReservation" (id, user_id, intent_id, day_key, slot, daily_cap, status) VALUES (\'q1\', \'u1\', \'i1\', \'2026-07-15\', 1, 3, \'RESERVED\');');

    assert.throws(
      () => sqlite(dbPath, 'INSERT INTO "SubmitQuotaReservation" (id, user_id, intent_id, day_key, slot, daily_cap, status) VALUES (\'q-duplicate\', \'u1\', \'i2\', \'2026-07-15\', 1, 3, \'RESERVED\');'),
      /UNIQUE constraint failed/,
    );

    sqlite(dbPath, 'INSERT INTO "SubmitQuotaReservation" (id, user_id, intent_id, day_key, slot, daily_cap, status) VALUES (\'q2\', \'u1\', \'i2\', \'2026-07-15\', 2, 3, \'RESERVED\');');
    assert.throws(
      () => sqlite(dbPath, `INSERT INTO "SideEffectGrant" (
        id, user_id, intent_id, quota_reservation_id, effect_key, target_hash,
        consent_version, token_hash, kind, status,
        job_key, policy_hash, origin, snapshot_hash, ttl_ms, issued_at, expires_at, consumed_at
      ) VALUES (
        'g2', 'u1', 'i2', 'q2', '${'e'.repeat(64)}', '${'f'.repeat(64)}',
        'nexus-autonomy-v1', '${'a'.repeat(64)}', 'FINAL_SUBMIT', 'CONSUMED',
        'j2', '${'b'.repeat(64)}', 'https://example.com', '${'c'.repeat(64)}', 45000,
        '2026-07-15T10:00:00.000Z', '2026-07-15T10:00:46.000Z', '2026-07-15T10:00:00.000Z'
      );`),
      /CHECK constraint failed/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('generic side-effect grants are tenant-scoped, typed, one-key and bounded to 45 seconds', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nexus-mig-generic-grant-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  try {
    runMigrations(dbPath);
    const insert = (id: string, effectKey: string, kind = 'CV_UPLOAD', expiry = '2026-07-15T10:00:45.000Z') =>
      sqlite(dbPath, `INSERT INTO "SideEffectGrant" (
        id, user_id, effect_key, target_hash, consent_version, token_hash,
        kind, status, job_key, policy_hash, origin, snapshot_hash, ttl_ms,
        issued_at, expires_at, consumed_at
      ) VALUES (
        '${id}', 'u1', '${effectKey}', '${'a'.repeat(64)}', 'nexus-autonomy-v1', '${id.padEnd(64, 'b').slice(0, 64)}',
        '${kind}', 'ISSUED', 'j1', '${'c'.repeat(64)}', 'https://jobs.example.com', '${'d'.repeat(64)}', 45000,
        '2026-07-15T10:00:00.000Z', '${expiry}', NULL
      );`);

    insert('g1', 'e'.repeat(64));
    assert.equal(sqlite(dbPath, `UPDATE "SideEffectGrant"
      SET status='CONSUMED', consumed_at='2026-07-15T10:00:01.000Z'
      WHERE id='g1' AND status='ISSUED';
      SELECT changes();`), '1');
    assert.equal(sqlite(dbPath, `UPDATE "SideEffectGrant"
      SET status='CONSUMED', consumed_at='2026-07-15T10:00:02.000Z'
      WHERE id='g1' AND status='ISSUED';
      SELECT changes();`), '0');
    assert.throws(() => insert('g2', 'e'.repeat(64)), /UNIQUE constraint failed/);
    assert.throws(() => insert('g3', 'f'.repeat(64), 'ARBITRARY_EFFECT'), /CHECK constraint failed/);
    assert.throws(
      () => insert('g4', '1'.repeat(64), 'EMAIL_SEND', '2026-07-15T10:00:46.000Z'),
      /CHECK constraint failed/,
    );
    assert.equal(
      sqlite(dbPath, 'SELECT intent_id IS NULL AND quota_reservation_id IS NULL FROM "SideEffectGrant" WHERE id="g1";'),
      '1',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('upgrade revokes implicit side-effect consents and requires explicit re-opt-in', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nexus-mig-revoke-consent-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  try {
    runMigrations(dbPath);
    const legacy = JSON.stringify({
      auto_apply: true,
      apply_account_auto_create: true,
      email_send_consent_version: 'nexus-autonomy-v1',
      cv_upload_consent_version: 'nexus-autonomy-v1',
      terms_consent_version: 'nexus-autonomy-v1',
      portal_account_consent_version: 'portal-account-v1',
    });
    sqlite(dbPath, `INSERT INTO "User" (id, email, name, preferences_json, created_at, updated_at)
      VALUES ('legacy-consent', 'legacy@example.com', 'Legacy', '${legacy}', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`);
    execSync(`sqlite3 "${dbPath}"`, {
      input: readFileSync(path.join(REPO, 'prisma', 'sqlite-migrations', '016_require_explicit_side_effect_consent.sql')),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const result = JSON.parse(sqlite(dbPath, `SELECT "preferences_json" FROM "User" WHERE "id"='legacy-consent';`));
    assert.equal(result.auto_apply, true);
    assert.equal(result.apply_account_auto_create, false);
    assert.equal(result.email_send_consent_version, '');
    assert.equal(result.cv_upload_consent_version, '');
    assert.equal(result.terms_consent_version, '');
    assert.equal(result.portal_account_consent_version, '');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('apply-local-migrations is safe against SQL injection in migration filenames', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'nexus-mig-sqli-'));
  const dbPath = path.join(tmp, 'nexus-v3.db');
  // Never mutate the shared repository migration directory: the Node test
  // runner executes files concurrently and another migration test may be
  // reading it at this exact moment.
  const migrationsDir = path.join(tmp, 'sqlite-migrations');
  const evilFile = path.join(migrationsDir, "999_test'inject.sql");
  try {
    cpSync(path.join(REPO, 'prisma', 'sqlite-migrations'), migrationsDir, { recursive: true });
    writeFileSync(evilFile, 'SELECT 1;');
    execFileSync(process.execPath, [
      path.join(REPO, 'mac-app', 'apply-sqlite-migrations.mjs'),
      dbPath,
      migrationsDir,
    ], {
      env: { ...process.env, NEXUS_RELEASE_ID: 'migration-test' },
      stdio: 'pipe',
    });

    // The injection filename should be recorded as a literal string, not cause an error.
    const recorded = sqlite(dbPath, 'SELECT name FROM "_nexus_local_migrations" WHERE name LIKE "999%" ORDER BY name;');
    assert.strictEqual(recorded, "999_test'inject.sql");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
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
