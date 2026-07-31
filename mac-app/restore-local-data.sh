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
MANIFEST_FILE="$BACKUP.manifest.json"
[ -f "$CHECKSUM_FILE" ] || { echo "Missing checksum: $CHECKSUM_FILE" >&2; exit 65; }
manifest_pending=false
if [ ! -f "$MANIFEST_FILE" ]; then
  # backup-local-data.sh creates the manifest only after this exact drill has
  # passed. Never expose that bootstrap exception to an operator restore or a
  # standalone drill.
  if [ "$MODE" = "--drill" ] && [ "${NEXUS_BACKUP_IN_PROGRESS:-}" = "1" ]; then
    manifest_pending=true
  else
    echo "Missing backup manifest: $MANIFEST_FILE" >&2
    exit 65
  fi
fi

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

schema_version="$(printf '%s\n' "$applied" | tail -n 1 | cut -d'|' -f1)"
ledger_hash="$(printf '%s\n' "$applied" | shasum -a 256 | awk '{print $1}')"
schema_hash="$(
  printf '%s\n' "$applied" \
    | awk -F '|' '{ print $1 ":" $2 }' \
    | shasum -a 256 \
    | awk '{print $1}'
)"
backup_size="$(stat -f%z "$BACKUP" 2>/dev/null || stat -c%s "$BACKUP")"

# A matching sidecar checksum alone is not sufficient evidence that this is a
# complete Nexus backup set. Bind the database to the manifest identity that
# was written only after the backup's restore drill succeeded. Do not require
# the current release/config here: restore must remain possible for rollback.
# The only exception is the in-process creation drill above, before the backup
# script has sealed its manifest.
if [ "$manifest_pending" != "true" ]; then
node - "$BACKUP" "$CHECKSUM_FILE" "$MANIFEST_FILE" "$schema_version" "$schema_hash" "$ledger_hash" "$backup_size" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');

const [, , backup, checksumFile, manifestFile, schemaVersion, schemaHash, ledgerHash, backupSize] = process.argv;
const fail = (message) => {
  process.stderr.write(`Backup manifest validation failed: ${message}\n`);
  process.exit(1);
};
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
} catch {
  fail('invalid JSON');
}
const checksum = fs.readFileSync(checksumFile, 'utf8').trim();
const expectedChecksum = `${manifest.sha256}  ${path.basename(backup)}`;
const isHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
if (!manifest || manifest.formatVersion !== 2) fail('unsupported format version');
if (manifest.database !== path.basename(backup)) fail('database name does not match backup');
if (!isHash(manifest.sha256) || checksum !== expectedChecksum) fail('checksum identity mismatch');
if (manifest.sizeBytes !== Number(backupSize)) fail('database size mismatch');
if (manifest.schemaVersion !== schemaVersion || manifest.schemaHash !== schemaHash) {
  fail('schema identity mismatch');
}
if (manifest.ledgerHash !== ledgerHash) fail('migration ledger identity mismatch');
if (typeof manifest.createdAt !== 'string' || !Number.isFinite(Date.parse(manifest.createdAt))) {
  fail('invalid creation timestamp');
}
if (typeof manifest.restoreDrillAt !== 'string' || !Number.isFinite(Date.parse(manifest.restoreDrillAt))) {
  fail('missing restore-drill timestamp');
}
if (!Number.isInteger(manifest.restoreDrillRtoSeconds) || manifest.restoreDrillRtoSeconds < 0) {
  fail('invalid restore-drill RTO');
}
if (!Number.isInteger(manifest.rpoTargetSeconds) || manifest.rpoTargetSeconds <= 0) {
  fail('invalid RPO target');
}
for (const field of ['releaseId', 'commitId', 'configHash']) {
  if (typeof manifest[field] !== 'string' || manifest[field].length === 0) fail(`missing ${field}`);
}
NODE
fi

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
