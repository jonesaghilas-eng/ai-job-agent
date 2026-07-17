#!/usr/bin/env bash
set -euo pipefail

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
DATABASE_URL="${DATABASE_URL:-file:$HOME/.nexus-data/nexus-v3.db}"

# Apply the local SQLite migration ledger. Files are matched in lexicographic
# order and recorded in `_nexus_local_migrations` so each migration runs once.

if [[ "$DATABASE_URL" == file:* ]]; then
  SQLITE_PATH="${DATABASE_URL#file:}"
  node "$REPO/mac-app/apply-sqlite-migrations.mjs" \
    "$SQLITE_PATH" \
    "$REPO/prisma/sqlite-migrations"
  exit 0
fi

# PostgreSQL fallback — kept for recovery/import only, not used at runtime.
PSQL="${PSQL:-$(command -v psql || true)}"
[ -x "$PSQL" ] || PSQL=/opt/homebrew/opt/postgresql@16/bin/psql

"$PSQL" "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE IF NOT EXISTS "_nexus_local_migrations" (
  name text PRIMARY KEY,
  checksum text,
  release_id text,
  schema_version text,
  applied_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE "_nexus_local_migrations" ADD COLUMN IF NOT EXISTS checksum text;
ALTER TABLE "_nexus_local_migrations" ADD COLUMN IF NOT EXISTS release_id text;
ALTER TABLE "_nexus_local_migrations" ADD COLUMN IF NOT EXISTS schema_version text;
SQL

for migration in "$REPO"/prisma/local-migrations/*.sql; do
  [ -f "$migration" ] || continue
  name="$(basename "$migration")"
  checksum="$(shasum -a 256 "$migration" | awk '{print $1}')"

  recorded="$("$PSQL" "$DATABASE_URL" -Atqc "SELECT COALESCE(checksum, '') FROM \"_nexus_local_migrations\" WHERE name = :'name'" -v name="$name")"
  if [ -n "$recorded" ]; then
    if [ "$recorded" != "$checksum" ]; then
      echo "MIGRATION_CHECKSUM_MISMATCH:$name" >&2
      exit 1
    fi
    continue
  fi
  legacy="$("$PSQL" "$DATABASE_URL" -Atqc "SELECT 1 FROM \"_nexus_local_migrations\" WHERE name = :'name' AND checksum IS NULL" -v name="$name")"
  if [ "$legacy" = "1" ]; then
    "$PSQL" "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
      -v name="$name" -v checksum="$checksum" -v release_id="${NEXUS_RELEASE_ID:-unversioned}" \
      -c "UPDATE \"_nexus_local_migrations\" SET checksum = :'checksum', release_id = :'release_id', schema_version = :'name' WHERE name = :'name' AND checksum IS NULL"
    continue
  fi

  # Migration and ledger insert are one transaction. A failed statement leaves
  # neither partial schema changes nor a false applied marker.
  "$PSQL" "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 \
    -v name="$name" -v checksum="$checksum" -v release_id="${NEXUS_RELEASE_ID:-unversioned}" \
    -f "$migration" \
    -c "INSERT INTO \"_nexus_local_migrations\" (name, checksum, release_id, schema_version) VALUES (:'name', :'checksum', :'release_id', :'name')"
done
