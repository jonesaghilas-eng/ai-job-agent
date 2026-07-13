# Phase 3 Status — Database Integrity & Migrations

**Date:** 2026-07-13  
**Branch:** `production-hardening/2026-07-phase0`  
**Commit:** `fd3c07b` — `Phase 3: Database integrity & migrations`

## What changed

### 1. ApplyTask uniqueness constraint
- Removed the incorrect `@@unique([apply_run_id, job_id])` from `prisma/schema.prisma`.
- Added migration `005_apply_task_user_job_unique.sql` which:
  - Drops the old `ApplyTask_apply_run_id_job_id_key` unique index.
  - Ensures the partial unique index `ApplyTask_one_active_per_user_job` exists on `(user_id, job_id)` for active states (`QUEUED`, `PREPARING`, `BROWSER_RUNNING`, `RETRY_SCHEDULED`, `BLOCKED_HUMAN`, `SUBMIT_UNVERIFIED`).
- This prevents the worker from leasing two active tasks for the same job across different runs while still allowing terminal/failed/skipped tasks to coexist.

### 2. SQL injection in migration script
- Rewrote `mac-app/apply-local-migrations.sh`:
  - SQLite path uses `sqlite3` parameter substitution (`.parameter set :name`) instead of string interpolation.
  - PostgreSQL path uses `:'name'` string-literal quoting.
  - Added `-bail` to stop on first migration error.

### 3. Deterministic migration baseline
- Replaced the `npx prisma db push` fallback in `mac-app/run-local-stack.sh` with a deterministic migration process.
- Added `prisma/sqlite-migrations/000_baseline_schema.sql` generated from `prisma migrate diff --from-empty --to-schema prisma/schema.prisma` and post-processed with `IF NOT EXISTS` for all tables/indexes.
- Fixed `003_domain_model_v3.sql` so it no longer references missing `mission_id` columns on fresh databases.

### 4. Rollback and recovery documentation
- Created `docs/MIGRATION_ROLLBACK.md` describing:
  - How migrations are applied and recorded in `_nexus_local_migrations`.
  - How to roll back a failed migration.
  - How to restore from a backup.
  - How to validate migration health.
  - Performance impact.

### 5. Regression tests
- Added `lib/migrations.test.ts` with tests covering:
  - Fresh database schema creation.
  - Idempotency and data preservation.
  - Active `ApplyTask` uniqueness per user/job.
  - SQL injection safety via a filename containing an apostrophe.
  - Existing populated database migration.

## Verification results

| Check | Command | Result |
|-------|---------|--------|
| Root typecheck | `npx tsc --noEmit` | ✅ pass |
| Worker typecheck | `cd worker && npx tsc --noEmit` | ✅ pass |
| Lint | `npm run lint` | ✅ 0 errors, 26 warnings |
| Build | `NEXUS_LOCAL_MODE=true NEXT_PUBLIC_NEXUS_LOCAL_MODE=true npm run build` | ✅ pass |
| Full verify | `npm run verify` | ✅ pass |
| Tests | `npm test` | ✅ 176 tests, 0 failures |

## Migration validation results

### Fresh database
- Created a temporary database and ran `mac-app/apply-local-migrations.sh`.
- All migrations `000` through `005` applied successfully.
- Schema includes all expected tables and indexes.
- `ApplyTask` has `ApplyTask_one_active_per_user_job` partial unique index and no `ApplyTask_apply_run_id_job_id_key`.

### Existing populated database
- Created a copy of `.nexus-local/nexus-v3.db` and ran migrations.
- Pre-existing data was preserved.
- Old unique index was dropped and partial unique index confirmed.
- No duplicate active `ApplyTask` rows were found in the real database prior to migration.

### SQL injection safety
- Added a temporary migration file with an apostrophe in its name (`999_test'inject.sql`).
- Script applied it without error and recorded the literal filename in `_nexus_local_migrations`.

## Performance impact

- Phase 3 migrations are metadata-only:
  - Drop one index (`ApplyTask_apply_run_id_job_id_key`).
  - Create one partial unique index (`ApplyTask_one_active_per_user_job`) if missing.
- No table rewrites or large data copies.
- Expected runtime: < 1 second on a 23 MB database.
- No runtime query performance degradation; the new partial index supports the same lookup paths.

## Migration plan for `.nexus-local/nexus-v3.db`

**Note:** This is the only remaining step to fully apply Phase 3 to the existing local database.

1. `mac-app/backup-local-data.sh` will create a backup before any migration.
2. `mac-app/apply-local-migrations.sh` will run `000_baseline_schema.sql` (no-op on existing tables), then `001`–`004` (already applied), and finally `005_apply_task_user_job_unique.sql`.
3. `005` will:
   - Drop `ApplyTask_apply_run_id_job_id_key`.
   - Create `ApplyTask_one_active_per_user_job` if missing.
4. Record `005_apply_task_user_job_unique.sql` in `_nexus_local_migrations`.

**Expected impact:**
- No data loss.
- No application downtime.
- The only functional change is the active-task uniqueness guarantee.
- If a duplicate active task were to exist (not found in current DB), the migration would fail with `UNIQUE constraint failed` and the app would not start until the duplicate is resolved.

**Rollback:** restore the backup created by `mac-app/backup-local-data.sh`.

## Updated production-readiness score

- **After Phases 0–2:** ~70%
- **After Phase 3:** **~75%**

Database integrity is now significantly improved. The remaining highest risks are worker runtime reliability and the browser automation pipeline.

## Remaining blockers (in priority order)

### Critical
1. Credentials still need rotation (OpenRouter, Skyvern). Checklist exists in `docs/CREDENTIAL_ROTATION_CHECKLIST.md`.

### High
2. Worker state is in-memory only (provider health, Browserbase circuit breaker, Skyvern cooldown). Lost on restart.
3. No graceful shutdown in worker; in-flight submissions may be interrupted.
4. No worker or integration tests yet.
5. Unstructured logging (151 `console.log/error/warn` calls across 66 files).
6. Browser automation portal-specific logic is unverified (CV upload, multi-step forms, submit confirmation).
7. `recordCost`/`persistLog` silently swallow errors in `lib/budget.ts` and `lib/ai-tasks.ts`.
8. `app/api/worker/connector-import` CORS `*` is broad.

### Medium
9. No ready/metrics endpoint beyond basic health.
10. No log rotation / structured logger.
11. Hardcoded model prices and intelligence estimates.
12. No installation/upgrade/rollback guide beyond docs.
13. Many UI pages and controls not end-to-end smoke-tested.
14. 26 lint warnings remain.

### Low
15. Legacy cloud/Railway references in docs.
16. `worker/Dockerfile` and `worker/railway.json` are legacy artifacts.

## Diff summary

```
Phase 3: Database integrity & migrations

 docs/MIGRATION_ROLLBACK.md                            |  98 +++++
 lib/migrations.test.ts                                | 124 +++++
 mac-app/apply-local-migrations.sh                    |  71 +++-
 mac-app/run-local-stack.sh                           |  10 +-
 prisma/schema.prisma                                  |   1 -
 prisma/sqlite-migrations/000_baseline_schema.sql     | 345 +++++++++++++++++
 prisma/sqlite-migrations/003_domain_model_v3.sql     |   6 +-
 prisma/sqlite-migrations/005_apply_task_user_job_unique.sql |  20 +
 8 files changed, 657 insertions(+), 18 deletions(-)
```

## Next steps

## Migration applied to real database

Migration `005` was applied to the real `.nexus-local/nexus-v3.db` on 2026-07-13.

- Backup created at `.nexus-local/backups/sqlite/20260713-apply-phase3/nexus-v3.db`.
- `apply-local-migrations.sh` exited with code 0.
- `005_apply_task_user_job_unique.sql` recorded in `_nexus_local_migrations`.
- `ApplyTask_apply_run_id_job_id_key` removed.
- `ApplyTask_one_active_per_user_job` confirmed.
- `PRAGMA integrity_check` returned `ok`.
- Row counts for `User`, `ApplyRun`, `ApplyTask`, `Job`, `AgentRun`, `Application`, and `SubmissionIntent` matched the backup exactly (no data loss).
- App was already running on `127.0.0.1:3210`; `/api/health` returned `{"ok":true,"db":"connected"}`.
- `npm run verify` and `npm test` both passed after migration.

Phase 3 is now fully complete.

## Next steps

Do not continue to Phase 4 until you explicitly approve it.
