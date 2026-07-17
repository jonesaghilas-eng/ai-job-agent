#!/usr/bin/env bash
set -euo pipefail

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
LAUNCH_LABEL="${NEXUS_LAUNCH_LABEL:-com.nexus.desktop.local}"
AGENT_CRON_LABEL="${NEXUS_AGENT_CRON_LABEL:-com.nexus.agent-cron}"
STATE_DIR="${NEXUS_STATE_DIR:-${HOME:?}/.nexus-data}"
ISOLATED_RUNTIME="${NEXUS_ISOLATED_RUNTIME:-false}"
if [ "$LAUNCH_LABEL" != "com.nexus.desktop.local" ]; then
  ISOLATED_RUNTIME=true
fi

export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

# Stop launchd agents.
launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/${LAUNCH_LABEL}.plist" >/dev/null 2>&1 || true
launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/${AGENT_CRON_LABEL}.plist" >/dev/null 2>&1 || true

# Stop local Postgres if running.
if [ "$ISOLATED_RUNTIME" != "true" ] && docker info >/dev/null 2>&1; then
  docker compose -f "$REPO/mac-app/docker-compose.local.yml" down >/dev/null 2>&1 || true
fi

# Kill any remaining Nexus processes tied to this repo.
pkill -f "$STATE_DIR/worker-profile" >/dev/null 2>&1 || true
if [ "$ISOLATED_RUNTIME" != "true" ]; then
  pkill -f "$REPO/worker/node_modules/tsx.*src/index.ts" >/dev/null 2>&1 || true
  pkill -f "$REPO/mac-app/telegram-poller.ts" >/dev/null 2>&1 || true
  pkill -f "node.*next start" >/dev/null 2>&1 || true
  pkill -f "next-server" >/dev/null 2>&1 || true
  pkill -f "$REPO/mac-app/nexus-desktop-service.sh" >/dev/null 2>&1 || true
  pkill -f "next build" >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do
    if ! pgrep -f "next build" >/dev/null 2>&1 && \
       ! pgrep -f "next-server" >/dev/null 2>&1 && \
       ! pgrep -f "$REPO/mac-app/nexus-desktop-service.sh" >/dev/null 2>&1; then
      break
    fi
    sleep 0.25
  done
  pkill -9 -f "next build" >/dev/null 2>&1 || true
  pkill -9 -f "next-server" >/dev/null 2>&1 || true
  pkill -9 -f "$REPO/mac-app/nexus-desktop-service.sh" >/dev/null 2>&1 || true
fi

echo "Nexus Desktop local stack stopped."
