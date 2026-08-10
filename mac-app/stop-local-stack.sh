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

SUPERVISOR_LOCK="$STATE_DIR/desktop-supervisor.lock"

child_pids() {
  local parent="${1:-}"
  [ -n "$parent" ] || return 0
  ps -ax -o pid,ppid | awk -v p="$parent" '$2 == p {print $1}'
}

kill_tree() {
  local pid="${1:-}"
  [ -n "$pid" ] || return 0
  local child
  for child in $(child_pids "$pid"); do
    kill_tree "$child"
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" >/dev/null 2>&1 || true
  fi
}

kill_tree_force() {
  local pid="${1:-}"
  [ -n "$pid" ] || return 0
  local child
  for child in $(child_pids "$pid"); do
    kill_tree_force "$child"
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" >/dev/null 2>&1 || true
  fi
}

stop_lock_owner() {
  [ -d "$SUPERVISOR_LOCK" ] || return 0
  local owner owner_command
  owner="$(cat "$SUPERVISOR_LOCK/pid" 2>/dev/null || true)"
  if [ -n "$owner" ] && [ "$owner" != "$$" ] && kill -0 "$owner" 2>/dev/null; then
    owner_command="$(ps -p "$owner" -o command= 2>/dev/null || true)"
    if [ -n "$owner_command" ] && [[ "$owner_command" == *"nexus-desktop-service.sh"* ]]; then
      kill_tree "$owner"
      for _ in $(seq 1 40); do
        kill -0 "$owner" 2>/dev/null || break
        sleep 0.25
      done
      kill_tree_force "$owner"
    fi
  fi
  if [ -f "$SUPERVISOR_LOCK/children" ]; then
    while IFS=':' read -r _name _pid; do
      [ -n "$_pid" ] || continue
      kill_tree_force "$_pid"
    done < "$SUPERVISOR_LOCK/children"
  fi
  rm -f "$SUPERVISOR_LOCK"/*
  rmdir "$SUPERVISOR_LOCK" 2>/dev/null || true
}

bootout_nexus_launchd() {
  local plist
  if [ -d "${HOME:?}/Library/LaunchAgents" ]; then
    for plist in "${HOME:?}/Library/LaunchAgents"/com.nexus.*.plist; do
      [ -e "$plist" ] || continue
      launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
    done
  fi
}

# Stop launchd agents first.
bootout_nexus_launchd

# Stop local Postgres if running.
if [ "$ISOLATED_RUNTIME" != "true" ] && docker info >/dev/null 2>&1; then
  docker compose -f "$REPO/mac-app/docker-compose.local.yml" down >/dev/null 2>&1 || true
fi

# Stop the supervisor and its tracked children from the lock.
stop_lock_owner

# Fall back to ps for any remaining Nexus processes. We never use pkill,
# pgrep-based mass kill, or port scanning.
sleep 0.5
set +o pipefail
candidate_pids="$(ps -ax -o pid,command \
  | grep -E 'nexus-desktop-service\.sh|NexusDesktop|next-server|next start|next build|tsx.*src/index\.ts|telegram-poller' \
  | grep -vE 'grep|awk|stop-local-stack|run-local-stack' \
  | awk -v me="$$" '$1 != me {print $1}' \
  | sort -u)" || true
set -o pipefail
for pid in $candidate_pids; do
  [ -n "$pid" ] || continue
  [ "$pid" = "$$" ] && continue
  kill_tree "$pid"
  for _ in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.25
  done
  kill_tree_force "$pid"
done

echo "Nexus Desktop local stack stopped."
