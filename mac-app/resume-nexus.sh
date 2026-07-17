#!/usr/bin/env bash
set -euo pipefail
set +x

# Resume a paused Nexus desktop runtime. This is an explicit operator action;
# the startup path never removes the kill-switch on its own.

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STATE_DIR="${NEXUS_STATE_DIR:-${HOME:?}/.nexus-data}"
PAUSE_FILE="$STATE_DIR/paused"
DRAIN_FILE="$STATE_DIR/draining"
LAUNCH_LABEL="${NEXUS_LAUNCH_LABEL:-com.nexus.desktop.local}"
APP_PORT="${NEXUS_LOCAL_PORT:-3210}"
APP_URL="http://127.0.0.1:${APP_PORT}"

if [ "${NEXUS_RESUME_CONFIRMED:-}" != "YES" ]; then
  echo "Resuming Nexus is an explicit operator action." >&2
  echo "Set NEXUS_RESUME_CONFIRMED=YES to confirm." >&2
  exit 77
fi

if [ ! -f "$PAUSE_FILE" ] && [ ! -f "$DRAIN_FILE" ]; then
  echo "Nexus is not paused or draining."
  exit 0
fi

if [ -f "$DRAIN_FILE" ]; then
  echo "Nexus is currently draining; remove $DRAIN_FILE before resuming." >&2
  exit 75
fi

rm -f "$PAUSE_FILE"
launchctl kickstart -k "gui/$(id -u)/${LAUNCH_LABEL}" >/dev/null 2>&1 || true

echo "Nexus pause removed. Waiting for local service..."
for _ in $(seq 1 60); do
  if curl -fsS "${APP_URL}/api/health" >/dev/null 2>&1; then
    echo "Nexus local service is healthy."
    exit 0
  fi
  sleep 1
done

echo "Local service did not become healthy within 60 seconds; check $STATE_DIR/desktop-service.err.log" >&2
exit 1
