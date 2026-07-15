#!/bin/bash
# Local maintenance agent — called by launchd (com.nexus.agent-cron.plist).
# It repairs leases, resolves inbox verification and lets the single command
# scheduler decide whether sourcing is needed.

REPO="$(cd "$(dirname "$0")/.." && pwd)"
STATE_DIR="$HOME/.nexus-data"
LOG="$STATE_DIR/cron.log"
URL="http://127.0.0.1:3210"
export NEXUS_DESKTOP_RUNTIME=true

# Development defaults may provide non-secret settings, but Keychain is loaded
# last and is authoritative for every desktop secret.
if [ -f "$REPO/.env.local" ]; then
  set -a
  . "$REPO/.env.local"
  set +a
fi
if [ -f "$HOME/.nexus-data/runtime.env" ]; then
  set -a
  . "$HOME/.nexus-data/runtime.env"
  set +a
fi
# shellcheck disable=SC1091
. "$REPO/mac-app/load-keychain-secrets.sh"

mkdir -p "$STATE_DIR"
ts() { date '+%Y-%m-%dT%H:%M:%SZ'; }

# Wait for the local server to be ready (up to 60s).
for i in $(seq 1 30); do
  if curl -fsS --max-time 3 "$URL/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done

AUTH_ARGS=(-H "Authorization: Bearer ${WORKER_SECRET:-}")

echo "[$(ts)] cron: durable maintenance" >> "$LOG"

"$REPO/mac-app/backup-local-data.sh" >/dev/null 2>&1 || true

MAINTENANCE_RESP=$(curl -fsS --max-time 120 "${AUTH_ARGS[@]}" -H 'content-type: application/json' \
  -d '{"limit":100}' "$URL/api/worker/maintenance" 2>&1)
echo "[$(ts)] maintenance: $MAINTENANCE_RESP" >> "$LOG"

TRIGGER_RESP=$(curl -fsS --max-time 60 "${AUTH_ARGS[@]}" -H 'content-type: application/json' \
  -d '{}' "$URL/api/worker/trigger-agent" 2>&1)
echo "[$(ts)] source-trigger: $TRIGGER_RESP" >> "$LOG"

echo "[$(ts)] cron: done" >> "$LOG"
