#!/usr/bin/env bash
set -euo pipefail

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
LAUNCH_LABEL="com.nexus.desktop.local"
AGENT_CRON_LABEL="com.nexus.agent-cron"

export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

# Stop launchd agents.
launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/${LAUNCH_LABEL}.plist" >/dev/null 2>&1 || true
launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/${AGENT_CRON_LABEL}.plist" >/dev/null 2>&1 || true

# Stop local Postgres if running.
if docker info >/dev/null 2>&1; then
  docker compose -f "$REPO/mac-app/docker-compose.local.yml" down >/dev/null 2>&1 || true
fi

# Kill any remaining Nexus processes tied to this repo.
pkill -f "$REPO/.nexus-local/worker-profile" >/dev/null 2>&1 || true
pkill -f "$REPO/worker/node_modules/tsx.*src/index.ts" >/dev/null 2>&1 || true
pkill -f "$REPO/mac-app/telegram-poller.ts" >/dev/null 2>&1 || true
pkill -f "$REPO/node_modules/.bin/next.*start" >/dev/null 2>&1 || true

echo "Nexus Desktop local stack stopped."
