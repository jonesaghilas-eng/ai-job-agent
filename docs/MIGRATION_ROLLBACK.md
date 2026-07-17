# Migration, backup, and rollback

## Safety invariants

- Local SQLite migrations are the only desktop schema path.
- Every migration and its ledger row commit in one `BEGIN IMMEDIATE`
  transaction.
- `_nexus_local_migrations.checksum` seals migration history. A changed applied
  migration stops startup with `MIGRATION_CHECKSUM_MISMATCH`.
- The global `.nexus-data/paused` marker is never removed by startup.
- Restore requires both the pause marker and the explicit
  `NEXUS_RESTORE_CONFIRMED=YES` operator confirmation.

## Apply and verify migrations

```bash
NEXUS_REPO="$PWD" ./mac-app/apply-local-migrations.sh
sqlite3 "$HOME/.nexus-data/nexus-v3.db" \
  'SELECT name, checksum, release_id FROM "_nexus_local_migrations" ORDER BY name;'
```

The migration runner configures WAL, verifies `quick_check` and
`foreign_key_check`, and refuses a packaged schema whose latest migration does
not match the ledger.

## Verified backups and restore drills

```bash
backup="$(./mac-app/backup-local-data.sh)"
./mac-app/restore-local-data.sh --drill "$backup"
```

The online SQLite backup API captures a consistent snapshot including source
WAL pages. A complete backup set contains:

- `nexus-v3-<UTC>.db`
- `nexus-v3-<UTC>.db.sha256`
- `nexus-v3-<UTC>.db.manifest.json`

The manifest records schema, ledger hash, release/config identity, WAL
checkpoint state, the four-hour RPO target, snapshot age, and the measured
restore-drill RTO. A backup is not retained unless every ledger checksum
matches its packaged migration and the drill copy opens cleanly and passes
integrity and foreign-key checks. Failed or interrupted sets, including WAL/SHM
sidecars, are removed; `.nexus-data/backup.failed` keeps readiness closed until
a complete verified set succeeds.

## Restore

Stop the runtime and create the pause marker first:

```bash
mkdir -p "$HOME/.nexus-data"
printf 'operator restore\n' > "$HOME/.nexus-data/paused"
launchctl bootout "gui/$(id -u)" \
  "$HOME/Library/LaunchAgents/com.nexus.desktop.local.plist" || true

NEXUS_RESTORE_CONFIRMED=YES \
  ./mac-app/restore-local-data.sh --restore \
  "$HOME/.nexus-data/backups/sqlite/nexus-v3-<UTC>.db"
```

Restore validates the file checksum, migration compatibility, integrity, and
foreign keys before replacing the database atomically. It also takes a safety
backup of the current database and clears only the stopped database's stale
`-wal`/`-shm` files. Never copy a database over a live WAL database manually.

Resume is a separate explicit operator action. Keep the pause marker in place
until the restored database and intended release have been reviewed.

## Controlled upgrade

```bash
NEXUS_UPGRADE_CONFIRMED=YES ./mac-app/upgrade-local-runtime.sh
```

The coordinator:

1. enables the durable drain marker and waits for active browser tasks;
2. pauses the runtime and creates a verified/drilled backup;
3. retains the previous application bundle;
4. builds and migrates;
5. starts with queue claims still held;
6. verifies release, schema, config, service heartbeats, browser, budget,
   schema-matching backup/RPO, queue, uncertain external runs, and dead letters;
7. removes the drain only after pre-readiness passes; and
8. automatically restores the backup and previous bundle if readiness fails.
