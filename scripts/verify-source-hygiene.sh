#!/usr/bin/env bash
set -euo pipefail

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$REPO"

tracked_runtime="$(
  git ls-files \
    | grep -E '(^|/)(\.nexus-(data|local)(/|$)|worker/nexus-profile(/|$)|__pycache__(/|$)|nexus-v3\.db($|-)|runtime\.env$|Cookies$|Login Data$)' \
    || true
)"
if [ -n "$tracked_runtime" ]; then
  echo "Tracked local runtime/PII files detected:" >&2
  printf '%s\n' "$tracked_runtime" >&2
  exit 1
fi

for required in package-lock.json worker/package-lock.json prisma/sqlite-migrations/000_baseline_schema.sql; do
  [ -f "$required" ] || { echo "Missing reproducibility input: $required" >&2; exit 1; }
done

if [ ! -f mac-app/skyvern-requirements.lock ]; then
  echo "Missing pinned Skyvern dependency lock; release cannot be reproducible." >&2
  exit 1
fi

if git ls-files '*.env' '*.env.*' \
  | grep -Ev '^(\.env\.example|worker/\.env\.example|mac-app/runtime-versions\.env)$' \
  | grep -q .; then
  echo "A non-template environment file is tracked." >&2
  exit 1
fi

printf 'source hygiene ok\n'
