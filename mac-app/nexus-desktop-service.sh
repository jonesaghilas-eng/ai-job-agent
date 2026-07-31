#!/usr/bin/env bash
set -euo pipefail
# Never allow an external `bash -x` invocation to echo runtime secrets loaded
# below. Operational logs may describe failures, but must not contain keys.
set +x

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
PACKAGED_RUNTIME=false
[ ! -f "$REPO/.nexus-packaged-runtime" ] || PACKAGED_RUNTIME=true
STATE_DIR="${NEXUS_STATE_DIR:-${HOME:?}/.nexus-data}"
RUNTIME_ENV="$STATE_DIR/runtime.env"
APP_PORT="${NEXUS_LOCAL_PORT:-3210}"
APP_URL="http://127.0.0.1:${APP_PORT}"
DATABASE_URL="file:$STATE_DIR/nexus-v3.db"
export NEXUS_DESKTOP_RUNTIME=true

mkdir -p "$STATE_DIR"
umask 077
PAUSE_FILE="$STATE_DIR/paused"
SUPERVISOR_LOCK="$STATE_DIR/desktop-supervisor.lock"

acquire_supervisor_lock() {
  if mkdir "$SUPERVISOR_LOCK" 2>/dev/null; then
    printf '%s\n' "$$" > "$SUPERVISOR_LOCK/pid"
    printf '%s\n' "$REPO/mac-app/nexus-desktop-service.sh" > "$SUPERVISOR_LOCK/executable"
    return 0
  fi

  local owner owner_command expected
  owner="$(sed -n '1p' "$SUPERVISOR_LOCK/pid" 2>/dev/null || true)"
  expected="$(sed -n '1p' "$SUPERVISOR_LOCK/executable" 2>/dev/null || true)"
  owner_command=""
  if [[ "$owner" =~ ^[0-9]+$ ]] && kill -0 "$owner" 2>/dev/null; then
    owner_command="$(ps -p "$owner" -o command= 2>/dev/null || true)"
  fi
  if [ -n "$owner_command" ] && [ "$expected" = "$REPO/mac-app/nexus-desktop-service.sh" ] \
    && [[ "$owner_command" == *"nexus-desktop-service.sh"* ]]; then
    printf '[%s] Refusing duplicate desktop supervisor; pid %s owns %s.\n' \
      "$(date '+%Y-%m-%d %H:%M:%S')" "$owner" "$SUPERVISOR_LOCK" >> "$STATE_DIR/desktop-service.err.log"
    exit 73
  fi

  rm -f "$SUPERVISOR_LOCK/pid" "$SUPERVISOR_LOCK/executable"
  rmdir "$SUPERVISOR_LOCK" 2>/dev/null || {
    echo "Could not reconcile stale desktop supervisor lock: $SUPERVISOR_LOCK" >&2
    exit 73
  }
  mkdir "$SUPERVISOR_LOCK"
  printf '%s\n' "$$" > "$SUPERVISOR_LOCK/pid"
  printf '%s\n' "$REPO/mac-app/nexus-desktop-service.sh" > "$SUPERVISOR_LOCK/executable"
}

release_supervisor_lock() {
  local owner
  owner="$(sed -n '1p' "$SUPERVISOR_LOCK/pid" 2>/dev/null || true)"
  [ "$owner" = "$$" ] || return 0
  rm -f "$SUPERVISOR_LOCK/pid" "$SUPERVISOR_LOCK/executable"
  rmdir "$SUPERVISOR_LOCK" 2>/dev/null || true
}

acquire_supervisor_lock

# A launchd service must be independently bootable after a fresh install or a
# partial/legacy upgrade. It cannot assume run-local-stack.sh already created
# the non-secret runtime file.
if [ ! -f "$RUNTIME_ENV" ]; then
  : > "$RUNTIME_ENV"
  chmod 600 "$RUNTIME_ENV"
fi

# Load .env.local only for local development; desktop launchd sets these explicitly.
if [ "$PACKAGED_RUNTIME" != "true" ] && [ -f "$REPO/.env.local" ]; then
  # shellcheck disable=SC1090
  set -a
  # shellcheck disable=SC1090
  source "$REPO/.env.local"
  set +a
fi

# Export the typed desktop runtime as one environment. worker/.env is a
# development-only file and must never override production flags.
NEXUS_STATE_DIR="$STATE_DIR" NEXUS_DESKTOP_RUNTIME=true \
  "$REPO/mac-app/migrate-secrets-to-keychain.sh" >/dev/null
unset NEXUS_LOCAL_USER_EMAIL NEXUS_LOCAL_USER_NAME
set -a
# shellcheck disable=SC1090
source "$RUNTIME_ENV"
set +a
# shellcheck disable=SC1091
source "$REPO/mac-app/load-keychain-secrets.sh"

for required_secret in WORKER_SECRET APP_ENCRYPTION_KEY NEXUS_DESKTOP_BOOTSTRAP_TOKEN NEXUS_SESSION_SECRET; do
  if [ -z "${!required_secret:-}" ]; then
    echo "Missing required Keychain secret: $required_secret" >&2
    exit 1
  fi
done
unset required_secret

# runtime.env is the desktop identity source of truth. Reading LOCAL_EMAIL
# before it allowed a stale development .env.local (including test@example.com)
# to select the wrong tenant for the lifetime of the service.
if [ -z "${NEXUS_LOCAL_USER_EMAIL:-}" ]; then
  device_id="$(uuidgen | tr '[:upper:]' '[:lower:]')"
  printf 'NEXUS_LOCAL_USER_EMAIL=nexus-%s@device.invalid\n' "$device_id" >> "$RUNTIME_ENV"
  NEXUS_LOCAL_USER_EMAIL="nexus-$device_id@device.invalid"
fi
if [ -z "${NEXUS_LOCAL_USER_NAME:-}" ]; then
  printf 'NEXUS_LOCAL_USER_NAME=Nexus\n' >> "$RUNTIME_ENV"
  NEXUS_LOCAL_USER_NAME="Nexus"
fi
chmod 600 "$RUNTIME_ENV"
LOCAL_EMAIL="$NEXUS_LOCAL_USER_EMAIL"
LOCAL_NAME="$NEXUS_LOCAL_USER_NAME"
# Keep native Node modules ABI-compatible with the Node/npm used to install
# dependencies. /usr/local/bin is the pinned Nexus runtime on this machine.
if [ "$PACKAGED_RUNTIME" = "true" ]; then
  export PATH="$REPO/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  export PLAYWRIGHT_BROWSERS_PATH="$REPO/playwright-browsers"
else
  export PATH="/usr/local/bin:/opt/homebrew/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
fi
export DATABASE_URL APP_URL WORKER_SECRET APP_ENCRYPTION_KEY NEXUS_DESKTOP_BOOTSTRAP_TOKEN NEXUS_SESSION_SECRET
: "${GOOGLE_CLIENT_ID:=}"
: "${GOOGLE_CLIENT_SECRET:=}"
: "${AI_GATEWAY_API_KEY:=}"
: "${PG_POOL_MAX:=5}"
export GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET AI_GATEWAY_API_KEY
export PG_POOL_MAX
export NEXUS_LOCAL_MODE=true
export NEXUS_STATE_DIR="$STATE_DIR"
export USER_DATA_DIR="$STATE_DIR/worker-profile"
export NEXUS_LOCAL_USER_EMAIL="$LOCAL_EMAIL"
export NEXUS_LOCAL_USER_NAME="$LOCAL_NAME"
export NEXT_PUBLIC_NEXUS_LOCAL_MODE=true
export WORKER_CONCURRENCY=1
export NEXUS_DAILY_BUDGET_USD="${NEXUS_DAILY_BUDGET_USD:-0.03}"
export NEXUS_RUN_BUDGET_USD="${NEXUS_RUN_BUDGET_USD:-0.01}"
export NEXUS_VISION_BUDGET_USD="${NEXUS_VISION_BUDGET_USD:-0.005}"
export NEXUS_NORMAL_MODEL="deepseek/deepseek-v4-flash"
export NEXUS_VISION_MODEL="qwen/qwen3-vl-8b-instruct"
# shellcheck disable=SC1091
source "$REPO/mac-app/load-release-identity.sh"
export AUTO_SOURCE_ENABLED="${AUTO_SOURCE_ENABLED:-false}"
export AUTO_TRIGGER_EVERY_MS="${AUTO_TRIGGER_EVERY_MS:-0}"

cd "$REPO"

# Schema compatibility is a control-plane preflight and must run even while
# automation is paused. No worker is started until the execution gate opens.
if ! "$REPO/mac-app/apply-local-migrations.sh" >> "$STATE_DIR/migrations.log" 2>&1; then
  printf '[%s] Local schema preflight failed; API and workers remain stopped.\n' \
    "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
  release_supervisor_lock
  exit 1
fi

# Prefer standalone output (no npm/node_modules needed at runtime). Fall back to
# the classic `next start` when standalone hasn't been built yet.
STANDALONE_SERVER="$REPO/.next-local/standalone/server.js"
if [ ! -f "$STANDALONE_SERVER" ] && [ ! -f "$REPO/.next-local/BUILD_ID" ]; then
  printf '[%s] Missing local Next bundle; attempting one automatic rebuild\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
  if NEXUS_IN_SERVICE_BOOTSTRAP=true \
    NEXUS_REPO="$REPO" NEXUS_STATE_DIR="$STATE_DIR" NEXUS_LOCAL_PORT="$APP_PORT" \
    "$REPO/mac-app/run-local-stack.sh" >> "$STATE_DIR/desktop-service.out.log" 2>&1; then
    printf '[%s] Automatic rebuild succeeded; starting service\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.out.log"
  else
    printf '[%s] Automatic rebuild failed; see build.log and desktop-service.out.log\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
    exit 1
  fi
fi

next_pid=""
next_launcher_pid=""
worker_pid=""
poller_pid=""

kill_tree() {
  local pid="${1:-}"
  [ -n "$pid" ] || return 0
  local child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    kill_tree "$child"
  done
  kill "$pid" >/dev/null 2>&1 || true
}

kill_tree_force() {
  local pid="${1:-}"
  [ -n "$pid" ] || return 0
  local child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    kill_tree_force "$child"
  done
  kill -9 "$pid" >/dev/null 2>&1 || true
}

clear_app_port() {
  local pid
  for pid in $(lsof -nP -tiTCP:"$APP_PORT" -sTCP:LISTEN 2>/dev/null || true); do
    kill_tree "$pid"
  done
  for _ in $(seq 1 20); do
    lsof -nP -tiTCP:"$APP_PORT" -sTCP:LISTEN >/dev/null 2>&1 || return 0
    sleep 0.25
  done
  for pid in $(lsof -nP -tiTCP:"$APP_PORT" -sTCP:LISTEN 2>/dev/null || true); do
    kill -9 "$pid" >/dev/null 2>&1 || true
  done
}

cleanup_children() {
  kill_tree "$next_launcher_pid"
  kill_tree "$next_pid"
  kill_tree "$worker_pid"
  kill_tree "$poller_pid"
  for _ in $(seq 1 20); do
    if ! kill -0 "${next_launcher_pid:-0}" 2>/dev/null &&
       ! kill -0 "${next_pid:-0}" 2>/dev/null &&
       ! kill -0 "${worker_pid:-0}" 2>/dev/null &&
       ! kill -0 "${poller_pid:-0}" 2>/dev/null; then
      break
    fi
    sleep 0.25
  done
  kill_tree_force "$next_launcher_pid"
  kill_tree_force "$next_pid"
  kill_tree_force "$worker_pid"
  kill_tree_force "$poller_pid"
  clear_app_port
}

cleanup_runtime() {
  cleanup_children
  release_supervisor_lock
}

trap 'cleanup_runtime; exit 0' INT TERM HUP
trap cleanup_runtime EXIT

rotate_log() {
  local file="$1"
  local max_bytes=$((5 * 1024 * 1024))
  [ -f "$file" ] || return 0
  [ "$(stat -f%z "$file" 2>/dev/null || printf '0')" -lt "$max_bytes" ] || : > "$file"
}

rotate_log "$STATE_DIR/next.log"
rotate_log "$STATE_DIR/worker.log"
rotate_log "$STATE_DIR/poller.log"
rotate_log "$STATE_DIR/desktop-service.out.log"
rotate_log "$STATE_DIR/desktop-service.err.log"

wait_for_api() {
  local url="${APP_URL}/api/health"
  for _ in $(seq 1 60); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

start_poller() {
  if [ -z "${TELEGRAM_BOT_TOKEN:-}" ]; then
    poller_pid=""
    return 0
  fi
  (
    export APP_URL="$APP_URL"
    export WORKER_SECRET="$WORKER_SECRET"
    export NEXUS_STATE_DIR="$STATE_DIR"
    export TELEGRAM_POLL_INTERVAL_MS="${TELEGRAM_POLL_INTERVAL_MS:-1000}"
    cd "$REPO"
    if [ -f "$REPO/bin/telegram-poller.mjs" ]; then
      exec "$REPO/bin/node" "$REPO/bin/telegram-poller.mjs"
    fi
    exec "$REPO/node_modules/.bin/tsx" mac-app/telegram-poller.ts
  ) >> "$STATE_DIR/poller.log" 2>&1 &
  poller_pid=$!
}

start_worker() {
  local local_app_url="$APP_URL"
  local local_database_url="$DATABASE_URL"
  local local_worker_secret="$WORKER_SECRET"
  (
    export APP_URL="$local_app_url"
    export DATABASE_URL="$local_database_url"
    export WORKER_SECRET="$local_worker_secret"
    export NEXUS_REPO="$REPO"
    export NEXUS_STATE_DIR="$STATE_DIR"
    export USER_DATA_DIR="$STATE_DIR/worker-profile"
    export WORKER_LOG_DIR="$STATE_DIR/logs/worker"
    export SKYVERN_LOCAL_MANAGED=true
    export SKYVERN_LOCAL_IDLE_MS="${SKYVERN_LOCAL_IDLE_MS:-300000}"
    export SKYVERN_HOME="$STATE_DIR/skyvern-home"
    export SKYVERN_ENV_FILE="$STATE_DIR/skyvern.env"
    export SKYVERN_BIN="$STATE_DIR/skyvern-venv/bin/skyvern"
    if [ "${SKYVERN_ENABLED:-false}" = "true" ] && [ -f "$SKYVERN_ENV_FILE" ]; then
      set -a
      # shellcheck disable=SC1090
      source "$SKYVERN_ENV_FILE"
      set +a
      export SKYVERN_ENABLED=true
    fi
    cd worker
    exec "$REPO/worker/node_modules/.bin/tsx" src/index.ts
  ) >> "$STATE_DIR/worker.log" 2>&1 &
  worker_pid=$!
}

stop_execution_plane() {
  kill_tree "$worker_pid"
  kill_tree "$poller_pid"
  worker_pid=""
  poller_pid=""
}

start_execution_plane() {
  [ -f "$PAUSE_FILE" ] && return 0
  if [ -z "$worker_pid" ] || ! kill -0 "$worker_pid" >/dev/null 2>&1; then
    start_worker
  fi
  if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] \
    && { [ -z "$poller_pid" ] || ! kill -0 "$poller_pid" >/dev/null 2>&1; }; then
    start_poller
  fi
}

run_pair() {
  if [ "${NEXUS_ISOLATED_RUNTIME:-false}" != "true" ]; then
    pkill -f "$REPO/worker/node_modules/tsx.*src/index.ts" >/dev/null 2>&1 || true
  fi
  # A poller orphaned by an interrupted launchd restart otherwise competes for
  # Telegram getUpdates and produces a permanent 409 conflict loop.
  if [ "${NEXUS_ISOLATED_RUNTIME:-false}" != "true" ]; then
    pkill -f "$REPO/node_modules/.bin/tsx mac-app/telegram-poller.ts" >/dev/null 2>&1 || true
    pkill -f "node.*mac-app/telegram-poller" >/dev/null 2>&1 || true
  fi
  pkill -f "$STATE_DIR/worker-profile/.*-stagehand" >/dev/null 2>&1 || true
  # Wait for the old Telegram poller to fully release the getUpdates session
  # before starting a new one; Telegram punishes overlapping getUpdates calls
  # with a 409 conflict that can persist for many seconds.
  if [ "${NEXUS_ISOLATED_RUNTIME:-false}" != "true" ]; then
    for _ in $(seq 1 20); do
      if ! pgrep -f "telegram-poller\.ts" >/dev/null 2>&1; then
        break
      fi
      sleep 0.25
    done
  fi
  # Remove stale lock file so the new poller can start immediately.
  rm -f "$STATE_DIR/telegram-poller.pid"
  clear_app_port
  if [ -f "$STANDALONE_SERVER" ]; then
    # v3: standalone output — no npm/node_modules needed, runs with the system Node.
    # The standalone server reads PORT from the environment (no --port flag).
    PORT="$APP_PORT" HOSTNAME="127.0.0.1" "${NEXUS_NODE_BIN:-node}" "$STANDALONE_SERVER" >> "$STATE_DIR/next.log" 2>&1 &
  else
    "$REPO/node_modules/.bin/next" start --hostname 127.0.0.1 --port "$APP_PORT" >> "$STATE_DIR/next.log" 2>&1 &
  fi
  next_launcher_pid=$!

  next_pid=""
  for _ in $(seq 1 40); do
    next_pid=$(lsof -nP -tiTCP:"$APP_PORT" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)
    [ -n "$next_pid" ] && break
    kill -0 "$next_launcher_pid" >/dev/null 2>&1 || break
    sleep 0.25
  done
  if [ -z "$next_pid" ]; then
    printf '[%s] Next.js exited during startup; see next.log\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
    kill_tree "$next_launcher_pid"
    next_launcher_pid=""
    next_pid=""
    return 1
  fi

  if ! wait_for_api; then
    printf '[%s] Next.js port open but /api/health did not become ready; see next.log\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
    kill_tree "$next_launcher_pid"
    next_launcher_pid=""
    next_pid=""
    return 1
  fi

  start_execution_plane

  # Docker/Homebrew owns database health and restart policy. Probing Postgres
  # through `docker compose exec` here used to fail transiently under load and
  # restart an otherwise healthy API/worker/poller trio every ~30 seconds.
  # The API is the desktop shell's critical process. Worker and Telegram are
  # independently restartable auxiliaries; one crash must not tear down the UI
  # or interrupt in-flight asset/API requests.
  local worker_backoff=3
  local poller_backoff=3
  while kill -0 "$next_pid" >/dev/null 2>&1; do
    if [ -f "$PAUSE_FILE" ]; then
      if [ -n "$worker_pid" ] || [ -n "$poller_pid" ]; then
        printf '[%s] Execution pause observed; API remains available while worker and poller stop.\n' \
          "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.out.log"
        stop_execution_plane
      fi
      sleep 2
      continue
    fi
    if [ -z "$worker_pid" ]; then
      start_worker
      worker_backoff=3
    elif ! kill -0 "$worker_pid" >/dev/null 2>&1; then
      wait "$worker_pid" >/dev/null 2>&1 || true
      printf '[%s] worker exited; restarting independently in %ss\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$worker_backoff" >> "$STATE_DIR/desktop-service.err.log"
      sleep "$worker_backoff"
      start_worker
      worker_backoff=$(( worker_backoff < 30 ? worker_backoff * 2 : 30 ))
    fi
    if [ -z "${TELEGRAM_BOT_TOKEN:-}" ]; then
      poller_pid=""
    elif [ -z "$poller_pid" ]; then
      start_poller
      poller_backoff=3
    elif ! kill -0 "$poller_pid" >/dev/null 2>&1; then
      wait "$poller_pid" >/dev/null 2>&1 || true
      printf '[%s] Telegram poller exited; restarting independently in %ss\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$poller_backoff" >> "$STATE_DIR/desktop-service.err.log"
      sleep "$poller_backoff"
      rm -f "$STATE_DIR/telegram-poller.pid"
      start_poller
      poller_backoff=$(( poller_backoff < 30 ? poller_backoff * 2 : 30 ))
    fi
    sleep 5
  done
  cleanup_children
  wait "$next_launcher_pid" "$worker_pid" "$poller_pid" >/dev/null 2>&1 || true
  next_launcher_pid=""
  next_pid=""
  worker_pid=""
  poller_pid=""
}

restart_backoff=3
max_backoff=60
pair_started_at=0
while true; do
  pair_started_at=$(date +%s)
  run_pair
  pair_ended_at=$(date +%s)
  runtime=$((pair_ended_at - pair_started_at))
  # If the trio was stable for a while, reset backoff so intermittent hiccups
  # recover quickly. Short crash loops keep backing off.
  if [ "$runtime" -ge 60 ] && [ "$restart_backoff" -gt 3 ]; then
    restart_backoff=3
    printf '[%s] trio was stable for %ss; resetting restart backoff\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$runtime" >> "$STATE_DIR/desktop-service.out.log"
  fi
  printf '[%s] API/worker/poller trio exited; restarting in %ss (logs preserved)\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$restart_backoff" >> "$STATE_DIR/desktop-service.err.log"
  sleep "$restart_backoff"
  restart_backoff=$(( restart_backoff * 2 ))
  [ "$restart_backoff" -gt "$max_backoff" ] && restart_backoff=$max_backoff
done
