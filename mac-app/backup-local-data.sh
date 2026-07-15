#!/usr/bin/env bash
set -euo pipefail

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STATE_DIR="$HOME/.nexus-data"
DB="$STATE_DIR/nexus-v3.db"
DEST="$STATE_DIR/backups/sqlite"
[ -f "$DB" ] || exit 0

mkdir -p "$DEST"
stamp="$(date +%Y%m%d-%H%M%S)"
target="$DEST/nexus-v3-$stamp.db"
/usr/bin/sqlite3 "$DB" ".timeout 10000" ".backup '$target'"
shasum -a 256 "$target" > "$target.sha256"
chmod 600 "$target" "$target.sha256"

# Keep seven verified snapshots. The PostgreSQL disaster-recovery dump remains
# separate until the SQLite cutover has been used successfully for a while.
ls -1t "$DEST"/nexus-v3-*.db 2>/dev/null | tail -n +8 | while read -r old; do
  rm -f "$old" "$old.sha256"
done
