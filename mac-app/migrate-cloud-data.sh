#!/usr/bin/env bash
set -euo pipefail

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

"$REPO/mac-app/run-local-stack.sh"
LOCAL_DATABASE_URL="postgresql://nexus:nexus@127.0.0.1:54329/nexus" \
  npx tsx "$REPO/mac-app/migrate-cloud-data.ts" --source-env "$REPO/.nexus-local/supabase-source.env" --apply
"$REPO/mac-app/run-local-stack.sh"
