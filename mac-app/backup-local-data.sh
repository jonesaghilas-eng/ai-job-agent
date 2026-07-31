#!/usr/bin/env bash
set -euo pipefail
set +x

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STATE_DIR="${NEXUS_STATE_DIR:-${HOME:?}/.nexus-data}"
DB="${NEXUS_DATABASE_PATH:-$STATE_DIR/nexus-v3.db}"
DEST="${NEXUS_BACKUP_DIR:-$STATE_DIR/backups/sqlite}"
SQLITE3="${SQLITE3:-/usr/bin/sqlite3}"

[ -f "$DB" ] || exit 0
mkdir -p "$DEST"
umask 077

lock="$DEST/.backup.lock"
if ! mkdir "$lock" 2>/dev/null; then
  owner="$(sed -n '1p' "$lock/pid" 2>/dev/null || true)"
  if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
    echo "A Nexus backup is already running (pid $owner): $lock" >&2
    exit 73
  fi
  rm -f "$lock/pid"
  rmdir "$lock" 2>/dev/null || {
    echo "Could not reconcile stale backup lock: $lock" >&2
    exit 73
  }
  mkdir "$lock"
fi
printf '%s\n' "$$" > "$lock/pid"
temporary=""
pending_set=""
completed=false
cleanup() {
  exit_status=$?
  if [ -n "$temporary" ]; then
    rm -f "$temporary" "$temporary-wal" "$temporary-shm"
  fi
  if [ -n "$pending_set" ]; then
    rm -f "$pending_set" "$pending_set-wal" "$pending_set-shm"
    rm -f "$pending_set.sha256" "$pending_set.manifest.json"
  fi
  rm -f "$lock/pid"
  rmdir "$lock" 2>/dev/null || true
  if [ "$completed" != "true" ]; then
    printf 'backup failed at %s (exit %s)\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$exit_status" \
      > "$STATE_DIR/backup.failed"
    chmod 600 "$STATE_DIR/backup.failed"
  fi
}
trap cleanup EXIT INT TERM HUP

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
target="$DEST/nexus-v3-$stamp.db"
collision=0
while [ -e "$target" ] || [ -e "$target.partial.$$" ]; do
  collision=$((collision + 1))
  target="$DEST/nexus-v3-$stamp-$$-$collision.db"
done
temporary="$target.partial.$$"

# PASSIVE never blocks writers. SQLite's online backup API then copies one
# consistent snapshot, including pages that still reside in the source WAL.
wal_checkpoint="$("$SQLITE3" "$DB" ".timeout 10000" 'PRAGMA wal_checkpoint(PASSIVE);')"
"$SQLITE3" "$DB" ".timeout 10000" ".backup '$temporary'"
chmod 600 "$temporary"

integrity="$("$SQLITE3" "$temporary" 'PRAGMA integrity_check;')"
if [ "$integrity" != "ok" ]; then
  echo "Backup integrity check failed: $integrity" >&2
  exit 1
fi
foreign_keys="$("$SQLITE3" "$temporary" 'PRAGMA foreign_key_check;')"
if [ -n "$foreign_keys" ]; then
  echo "Backup foreign-key check failed" >&2
  exit 1
fi

schema_version="$("$SQLITE3" "$temporary" \
  'SELECT COALESCE(MAX(name), "") FROM "_nexus_local_migrations";' 2>/dev/null || true)"
if [ -z "$schema_version" ]; then
  echo "Backup has no migration-ledger schema version" >&2
  exit 1
fi
ledger_rows="$(
  "$SQLITE3" "$temporary" \
    'SELECT name || "|" || COALESCE(checksum, "") FROM "_nexus_local_migrations" ORDER BY name;' \
    2>/dev/null || true
)"
[ -n "$ledger_rows" ] || { echo "Backup migration ledger is empty" >&2; exit 1; }
while IFS='|' read -r migration_name recorded_checksum; do
  if [[ ! "$migration_name" =~ ^[0-9]{3}_[A-Za-z0-9._-]+\.sql$ ]]; then
    echo "Backup contains an invalid migration name: $migration_name" >&2
    exit 1
  fi
  if [[ ! "$recorded_checksum" =~ ^[a-f0-9]{64}$ ]]; then
    echo "Backup contains an unsealed migration checksum: $migration_name" >&2
    exit 1
  fi
  packaged_migration="$REPO/prisma/sqlite-migrations/$migration_name"
  [ -f "$packaged_migration" ] \
    || { echo "Backup requires an unpackaged migration: $migration_name" >&2; exit 1; }
  packaged_checksum="$(shasum -a 256 "$packaged_migration" | awk '{print $1}')"
  [ "$recorded_checksum" = "$packaged_checksum" ] \
    || { echo "Backup migration checksum mismatch: $migration_name" >&2; exit 1; }
done <<< "$ledger_rows"

ledger_hash="$(
  printf '%s\n' "$ledger_rows" | shasum -a 256 | awk '{print $1}'
)"
schema_hash="$(
  printf '%s\n' "$ledger_rows" \
    | awk -F '|' '{ print $1 ":" $2 }' \
    | shasum -a 256 \
    | awk '{print $1}'
)"

"$SQLITE3" "$temporary" 'PRAGMA wal_checkpoint(TRUNCATE);' >/dev/null
rm -f "$temporary-wal" "$temporary-shm"
mv "$temporary" "$target"
temporary=""
pending_set="$target"
checksum="$(shasum -a 256 "$target" | awk '{print $1}')"
printf '%s  %s\n' "$checksum" "$(basename "$target")" > "$target.sha256"
chmod 600 "$target.sha256"

size_bytes="$(stat -f%z "$target" 2>/dev/null || stat -c%s "$target")"
created_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# A backup is not accepted until a separate temporary copy has been opened and
# validated by the restore path. This never touches the live database.
# The manifest is sealed only after this drill returns. The child receives a
# narrowly-scoped marker so it can validate the just-created database before
# the final manifest exists; operator drills and all restores still require it.
drill_result="$(NEXUS_BACKUP_IN_PROGRESS=1 "$REPO/mac-app/restore-local-data.sh" --drill "$target")"
drill_rto="$(
  printf '%s' "$drill_result" \
    | /usr/bin/sed -n 's/.*"rtoSeconds":\([0-9][0-9]*\).*/\1/p'
)"
[ -n "$drill_rto" ] || { echo "Restore drill did not report an RTO" >&2; exit 1; }

manifest="$target.manifest.json"
printf '%s\n' \
  "{\"formatVersion\":2,\"createdAt\":\"$created_at\",\"database\":\"$(basename "$target")\",\"sha256\":\"$checksum\",\"sizeBytes\":$size_bytes,\"schemaVersion\":\"$schema_version\",\"schemaHash\":\"$schema_hash\",\"ledgerHash\":\"$ledger_hash\",\"releaseId\":\"${NEXUS_RELEASE_ID:-unversioned}\",\"commitId\":\"${NEXUS_BUILD_SHA:-local}\",\"configHash\":\"${NEXUS_CONFIG_HASH:-unversioned}\",\"walCheckpoint\":\"$wal_checkpoint\",\"rpoTargetSeconds\":${NEXUS_BACKUP_RPO_SECONDS:-14400},\"snapshotAgeSeconds\":0,\"restoreDrillAt\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"restoreDrillRtoSeconds\":$drill_rto}" \
  > "$manifest"
chmod 600 "$manifest"
pending_set=""

# Retain seven complete, verified backup sets.
find "$DEST" -maxdepth 1 -type f -name 'nexus-v3-*.db' -print \
  | LC_ALL=C sort -r \
  | tail -n +8 \
  | while IFS= read -r old; do
      case "$old" in
        "$DEST"/nexus-v3-*.db)
          rm -f "$old" "$old.sha256" "$old.manifest.json"
          ;;
      esac
    done

rm -f "$STATE_DIR/backup.failed"
completed=true
printf '%s\n' "$target"
