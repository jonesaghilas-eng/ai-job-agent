#!/usr/bin/env bash
set -euo pipefail

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
DATABASE_URL="${DATABASE_URL:-file:$REPO/.nexus-local/nexus-v3.db}"

# Apply the local SQLite migration ledger. Files are matched in lexicographic
# order and recorded in `_nexus_local_migrations` so each migration runs once.

if [[ "$DATABASE_URL" == file:* ]]; then
  SQLITE_PATH="${DATABASE_URL#file:}"
  SQLITE3="${SQLITE3:-/usr/bin/sqlite3}"

  # Ensure the migration ledger table exists before we query it.
  "$SQLITE3" "$SQLITE_PATH" 'CREATE TABLE IF NOT EXISTS "_nexus_local_migrations" (name TEXT PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP);'

  for migration in "$REPO"/prisma/sqlite-migrations/*.sql; do
    [ -f "$migration" ] || continue
    name="$(basename "$migration")"

    # Check whether this migration has already been applied.
    applied="$("$SQLITE3" "$SQLITE_PATH" ".parameter set :name $name" "SELECT 1 FROM \"_nexus_local_migrations\" WHERE name = :name;")"
    [ "$applied" = "1" ] && continue

    # Run the migration. -bail stops on the first error.
    "$SQLITE3" "$SQLITE_PATH" -bail < "$migration"

    # Record the migration. Using parameter substitution protects the ledger
    # from injection if a filename ever contains special characters.
    "$SQLITE3" "$SQLITE_PATH" ".parameter set :name $name" "INSERT INTO \"_nexus_local_migrations\" (name) VALUES (:name);"
  done
  exit 0
fi

# PostgreSQL fallback — kept for recovery/import only, not used at runtime.
PSQL="${PSQL:-$(command -v psql || true)}"
[ -x "$PSQL" ] || PSQL=/opt/homebrew/opt/postgresql@16/bin/psql

"$PSQL" "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE IF NOT EXISTS "_nexus_local_migrations" (
  name text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SQL

for migration in "$REPO"/prisma/local-migrations/*.sql; do
  [ -f "$migration" ] || continue
  name="$(basename "$migration")"

  # Check whether this migration has already been applied.
  applied="$("$PSQL" "$DATABASE_URL" -Atqc "SELECT 1 FROM \"_nexus_local_migrations\" WHERE name = :'name'" -v name="$name")"
  [ "$applied" = "1" ] && continue

  # Run the migration.
  "$PSQL" "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f "$migration"

  # Record the migration.
  "$PSQL" "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "INSERT INTO \"_nexus_local_migrations\" (name) VALUES (:'name')" -v name="$name"
done
