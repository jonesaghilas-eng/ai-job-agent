#!/usr/bin/env bash
set -euo pipefail
set +x

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STATE_DIR="${NEXUS_STATE_DIR:-${HOME:?}/.nexus-data}"
DB="${NEXUS_DATABASE_PATH:-$STATE_DIR/nexus-v3.db}"
SQLITE3="${SQLITE3:-/usr/bin/sqlite3}"
MODE="${1:-}"
BACKUP="${2:-}"

if [ "$MODE" != "--drill" ] && [ "$MODE" != "--restore" ]; then
  echo "usage: restore-local-data.sh --drill|--restore <backup.db>" >&2
  exit 64
fi
if [ -z "$BACKUP" ] || [ ! -f "$BACKUP" ]; then
  echo "Backup does not exist: ${BACKUP:-missing}" >&2
  exit 66
fi
BACKUP="$(cd "$(dirname "$BACKUP")" && pwd)/$(basename "$BACKUP")"
CHECKSUM_FILE="$BACKUP.sha256"
[ -f "$CHECKSUM_FILE" ] || { echo "Missing checksum: $CHECKSUM_FILE" >&2; exit 65; }

(
  cd "$(dirname "$BACKUP")"
  shasum -a 256 -c "$(basename "$CHECKSUM_FILE")" >/dev/null
)

integrity="$("$SQLITE3" "$BACKUP" 'PRAGMA integrity_check;')"
[ "$integrity" = "ok" ] || { echo "Backup integrity failed: $integrity" >&2; exit 1; }
foreign_keys="$("$SQLITE3" "$BACKUP" 'PRAGMA foreign_key_check;')"
[ -z "$foreign_keys" ] || { echo "Backup foreign-key check failed" >&2; exit 1; }

applied="$("$SQLITE3" "$BACKUP" \
  'SELECT name || "|" || COALESCE(checksum, "") FROM "_nexus_local_migrations" ORDER BY name;' \
  2>/dev/null || true)"
[ -n "$applied" ] || { echo "Backup migration ledger is missing or empty" >&2; exit 1; }
while IFS='|' read -r name recorded_checksum; do
  if [[ ! "$name" =~ ^[0-9]{3}_[A-Za-z0-9._-]+\.sql$ ]]; then
    echo "Backup contains an invalid migration name: $name" >&2
    exit 1
  fi
  if [[ ! "$recorded_checksum" =~ ^[a-f0-9]{64}$ ]]; then
    echo "Backup contains an unsealed migration checksum: $name" >&2
    exit 1
  fi
  migration="$REPO/prisma/sqlite-migrations/$name"
  [ -f "$migration" ] || { echo "Backup requires unpackaged migration: $name" >&2; exit 1; }
  packaged_checksum="$(shasum -a 256 "$migration" | awk '{print $1}')"
  [ "$recorded_checksum" = "$packaged_checksum" ] \
    || { echo "Backup migration checksum mismatch: $name" >&2; exit 1; }
done <<< "$applied"

drill_directory="$(mktemp -d "${TMPDIR:-/tmp}/nexus-restore-drill.XXXXXX")"
drill_db="$drill_directory/nexus-v3.db"
restore_tmp=""
started_at="$(date +%s)"
cleanup() {
  rm -rf "$drill_directory"
  if [ -n "$restore_tmp" ]; then
    rm -f "$restore_tmp" "$restore_tmp-wal" "$restore_tmp-shm"
  fi
}
trap cleanup EXIT INT TERM HUP
"$SQLITE3" "$BACKUP" ".backup '$drill_db'"
[ "$("$SQLITE3" "$drill_db" 'PRAGMA integrity_check;')" = "ok" ] \
  || { echo "Restored drill copy failed integrity check" >&2; exit 1; }
[ -z "$("$SQLITE3" "$drill_db" 'PRAGMA foreign_key_check;')" ] \
  || { echo "Restored drill copy failed foreign-key check" >&2; exit 1; }
rto_seconds="$(( $(date +%s) - started_at ))"

if [ "$MODE" = "--drill" ]; then
  printf '{"ok":true,"mode":"drill","rtoSeconds":%s,"schemaVersion":"%s"}\n' \
    "$rto_seconds" \
    "$("$SQLITE3" "$drill_db" 'SELECT MAX(name) FROM "_nexus_local_migrations";')"
  exit 0
fi

[ "${NEXUS_RESTORE_CONFIRMED:-}" = "YES" ] \
  || { echo "Set NEXUS_RESTORE_CONFIRMED=YES for an explicit restore" >&2; exit 77; }
[ -f "$STATE_DIR/paused" ] \
  || { echo "Restore requires the Nexus pause marker: $STATE_DIR/paused" >&2; exit 75; }
if lsof -nP -iTCP:"${NEXUS_LOCAL_PORT:-3210}" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Restore refused while the Nexus API port is listening" >&2
  exit 75
fi

mkdir -p "$(dirname "$DB")"
if [ -f "$DB" ]; then
  NEXUS_DATABASE_PATH="$DB" "$REPO/mac-app/backup-local-data.sh" >/dev/null
fi
restore_tmp="$DB.restore.$$"
"$SQLITE3" "$drill_db" ".backup '$restore_tmp'"
"$SQLITE3" "$restore_tmp" 'PRAGMA wal_checkpoint(TRUNCATE);' >/dev/null
rm -f "$restore_tmp-wal" "$restore_tmp-shm"
chmod 600 "$restore_tmp"
mv "$restore_tmp" "$DB"
restore_tmp=""
rm -f "$DB-wal" "$DB-shm"

printf '{"ok":true,"mode":"restore","rtoSeconds":%s,"database":"%s"}\n' "$rto_seconds" "$DB"
