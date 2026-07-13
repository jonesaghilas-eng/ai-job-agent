# Migration Rollback & Recovery

## How migrations are applied

Migrations live in `prisma/sqlite-migrations/` and are applied by `mac-app/apply-local-migrations.sh`.

The script:

1. Creates `_nexus_local_migrations` (if missing) to track applied migrations.
2. Iterates migration files in lexicographic order.
3. For each migration, runs it once and records the filename.

Migration files use `IF NOT EXISTS` / `DROP IF EXISTS` so re-running is safe, but the ledger prevents re-runs.

## Rollback a single migration

If a migration fails and the app does not start, the failed migration is not recorded in `_nexus_local_migrations`. The fix is:

1. Fix the migration file in `prisma/sqlite-migrations/`.
2. Run `mac-app/apply-local-migrations.sh` again.
3. Verify the migration appears in `_nexus_local_migrations`:
   ```bash
   sqlite3 .nexus-local/nexus-v3.db 'SELECT name FROM "_nexus_local_migrations" ORDER BY name;'
   ```

## Recover from a corrupted database

If migrations leave the database in a broken state, stop the app and restore from the latest backup.

Backups are created by `mac-app/backup-local-data.sh` before every migration run and stored in `.nexus-local/backups/sqlite/<timestamp>/`.

```bash
# List available backups
ls -lt .nexus-local/backups/sqlite | head -10

# Restore a backup (replace <timestamp> with the desired directory)
cp .nexus-local/backups/sqlite/<timestamp>/nexus-v3.db .nexus-local/nexus-v3.db

# Re-apply migrations
bash mac-app/apply-local-migrations.sh
```

## Full rollback to pre-Phase 3 state

Before Phase 3, the baseline was created by `prisma db push` and migrations were applied from `prisma/sqlite-migrations/`. To restore the pre-Phase 3 schema while keeping data:

1. Restore the most recent backup from before the migration run.
2. Re-run `mac-app/apply-local-migrations.sh`.

If no backup exists, recovery is manual. Contact the maintainer and do not attempt to edit `nexus-v3.db` directly unless you have a copy.

## Validate migration health

Run a quick health check:

```bash
sqlite3 .nexus-local/nexus-v3.db 'PRAGMA integrity_check;'
sqlite3 .nexus-local/nexus-v3.db 'SELECT name FROM "_nexus_local_migrations" ORDER BY name;'
sqlite3 .nexus-local/nexus-v3.db 'SELECT name FROM sqlite_master WHERE type="index" AND tbl_name="ApplyTask";'
```

Expected `ApplyTask` indexes:
- `ApplyTask_user_id_status_idx`
- `ApplyTask_status_next_attempt_at_idx`
- `ApplyTask_job_id_idx`
- `ApplyTask_apply_run_id_idx`
- `ApplyTask_one_active_per_user_job` (partial unique index)

The old index `ApplyTask_apply_run_id_job_id_key` should not be present after Phase 3.

## Performance impact

The Phase 3 migrations are small metadata changes:

- Dropping one index (`ApplyTask_apply_run_id_job_id_key`).
- Creating one partial unique index (`ApplyTask_one_active_per_user_job`) if missing.
- No table rewrites or data copies.
- Expected runtime: < 1 second on databases up to several hundred megabytes.
