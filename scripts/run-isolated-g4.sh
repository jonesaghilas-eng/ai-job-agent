#!/usr/bin/env bash
set -euo pipefail

REPO="/Users/zina/ai-job-agent"
GATE="G4"
export SCENARIO="${SCENARIO:-dom-changes}"
PORTAL_URL="http://localhost:3999"

# Find a free loopback port.
APP_PORT=$(python3 - <<'PY'
import socket
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.bind(('127.0.0.1', 0))
port = s.getsockname()[1]
s.close()
print(port)
PY
)

STATE_DIR="/tmp/nexus-isolated-g4-$(uuidgen | tr '[:upper:]' '[:lower:]')"
mkdir -p "$STATE_DIR"

echo "[$GATE] isolated state: $STATE_DIR"
echo "[$GATE] app port: $APP_PORT"
echo "[$GATE] scenario: $SCENARIO"

# Reuse the existing local Skyvern installation; the service looks for
# skyvern-home, skyvern.env and skyvern-venv inside NEXUS_STATE_DIR.
mkdir -p "$STATE_DIR/skyvern-venv/bin"
cp -R "$HOME/.nexus-data/skyvern-home" "$STATE_DIR/skyvern-home"
cp "$HOME/.nexus-data/skyvern.env" "$STATE_DIR/skyvern.env"
ln -s "$HOME/.nexus-data/skyvern-venv/bin/skyvern" "$STATE_DIR/skyvern-venv/bin/skyvern"

export NEXUS_REPO="$REPO"
export NEXUS_STATE_DIR="$STATE_DIR"
export NEXUS_LOCAL_PORT="$APP_PORT"
export NEXUS_ISOLATED_RUNTIME="true"
export NEXUS_DESKTOP_RUNTIME="true"
export NEXUS_LOCAL_USER_EMAIL="test@example.com"
export NEXUS_LOCAL_USER_NAME="Test Candidate"

# Budget: G4 caps the total run at $0.0015 and the vision/Skyvern portion
# separately at the same cap.
export NEXUS_RUN_BUDGET_USD="0.0015"
export NEXUS_DAILY_BUDGET_USD="0.005"
export NEXUS_VISION_BUDGET_USD="0.0015"

# Engine config: Stagehand local owned + Skyvern local fallback.
export STAGEHAND_ENABLED="${STAGEHAND_ENABLED:-true}"
export STAGEHAND_LOCAL="${STAGEHAND_LOCAL:-true}"
export STAGEHAND_LOCAL_OWNED="${STAGEHAND_LOCAL_OWNED:-true}"
export STAGEHAND_LOCAL_CDP="${STAGEHAND_LOCAL_CDP:-false}"
export SKYVERN_ENABLED="${SKYVERN_ENABLED:-true}"
export SKYVERN_LOCAL_MANAGED="${SKYVERN_LOCAL_MANAGED:-true}"

# Point the worker at the real venv python; the service overrides
# SKYVERN_HOME/SKYVERN_ENV_FILE/SKYVERN_BIN but not SKYVERN_PYTHON.
export SKYVERN_PYTHON="$HOME/.nexus-data/skyvern-venv/bin/python"

export WORKER_CONCURRENCY="1"
export POLL_INTERVAL_MS="3000"

export DATABASE_URL="file:$STATE_DIR/nexus-v3.db"
export APP_URL="http://127.0.0.1:$APP_PORT"

SERVICE_PID=""

cleanup() {
  if [[ -n "$SERVICE_PID" ]] && kill -0 "$SERVICE_PID" 2>/dev/null; then
    echo "[$GATE] stopping isolated service..."
    kill -TERM "$SERVICE_PID" 2>/dev/null || true
    for i in {1..20}; do
      if ! kill -0 "$SERVICE_PID" 2>/dev/null; then break; fi
      sleep 0.25
    done
    kill -9 "$SERVICE_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# Start the desktop service (migrations + Next.js standalone + worker).
echo "[$GATE] starting isolated Nexus service..."
"$REPO/mac-app/nexus-desktop-service.sh" >"$STATE_DIR/desktop-service.out.log" 2>"$STATE_DIR/desktop-service.err.log" &
SERVICE_PID=$!

# Wait for API health.
HEALTH_URL="$APP_URL/api/health"
for i in $(seq 1 240); do
  if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
    echo "[$GATE] API ready at $APP_URL"
    break
  fi
  if ! kill -0 "$SERVICE_PID" 2>/dev/null; then
    echo "[$GATE] service exited early; see $STATE_DIR/desktop-service.err.log"
    tail -50 "$STATE_DIR/desktop-service.err.log" || true
    exit 1
  fi
  sleep 1
done

# Verify the service is still alive.
if ! curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
  echo "[$GATE] API did not become ready"
  tail -100 "$STATE_DIR/desktop-service.err.log" || true
  exit 1
fi

# Seed the database.
echo "[$GATE] seeding isolated database..."
cd "$REPO"
npx tsx scripts/seed-isolated.ts "$DATABASE_URL"

# Reset the portal and run the scenario.
echo "[$GATE] resetting portal and injecting '$SCENARIO'..."
curl -fsS -X POST "$PORTAL_URL/admin/inject/reset" >/dev/null
curl -fsS -X POST "$PORTAL_URL/admin/inject/$SCENARIO" >/dev/null

# Create job/run and poll.
echo "[$GATE] creating job and waiting for terminal..."
NEXUS_LOCAL_MODE=true NEXUS_DESKTOP_RUNTIME=true DATABASE_URL="$DATABASE_URL" APP_URL="$APP_URL" PORTAL_URL="$PORTAL_URL" SCENARIO="$SCENARIO" npx tsx scripts/run-isolated-g3.ts

echo "[$GATE] done. Logs: $STATE_DIR"
