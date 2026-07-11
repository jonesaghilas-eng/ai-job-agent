#!/usr/bin/env bash
set -euo pipefail

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STATE_DIR="$REPO/.nexus-local"
RUNTIME_ENV="$STATE_DIR/runtime.env"
APP_PORT="${NEXUS_LOCAL_PORT:-3210}"
APP_URL="http://127.0.0.1:${APP_PORT}"
DATABASE_URL="postgresql://nexus:nexus@127.0.0.1:54329/nexus"
LOCAL_EMAIL="${NEXUS_LOCAL_USER_EMAIL:-jones.aghilas@gmail.com}"
LOCAL_NAME="${NEXUS_LOCAL_USER_NAME:-Jones Dabbab}"

# shellcheck disable=SC1090
source "$RUNTIME_ENV"
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export DATABASE_URL APP_URL WORKER_SECRET APP_ENCRYPTION_KEY
: "${GOOGLE_CLIENT_ID:=}"
: "${GOOGLE_CLIENT_SECRET:=}"
: "${AI_GATEWAY_API_KEY:=}"
: "${OPENROUTER_API_KEY:=}"
: "${BROWSERBASE_API_KEY:=}"
: "${BROWSERBASE_PROJECT_ID:=}"
: "${OPENAI_API_KEY:=}"
export GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET AI_GATEWAY_API_KEY OPENROUTER_API_KEY
export BROWSERBASE_API_KEY BROWSERBASE_PROJECT_ID OPENAI_API_KEY
export NEXUS_LOCAL_MODE=true
NEXUS_LOCAL_USER_EMAIL="${NEXUS_LOCAL_USER_EMAIL:-$LOCAL_EMAIL}"
NEXUS_LOCAL_USER_NAME="${NEXUS_LOCAL_USER_NAME:-$LOCAL_NAME}"
export NEXUS_LOCAL_USER_EMAIL NEXUS_LOCAL_USER_NAME
export NEXT_PUBLIC_NEXUS_LOCAL_MODE=true
export NEXT_PUBLIC_NEXUS_LOCAL_USER_EMAIL="$NEXUS_LOCAL_USER_EMAIL"
export NEXT_PUBLIC_NEXUS_LOCAL_USER_NAME="$NEXUS_LOCAL_USER_NAME"

cd "$REPO"

PAUSE_FILE="$STATE_DIR/paused"
while [ -f "$PAUSE_FILE" ]; do
  printf '[%s] Paused by %s. Waiting.\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$PAUSE_FILE" >> "$STATE_DIR/desktop-service.out.log"
  sleep 30
done

if [ ! -f "$REPO/.next-local/BUILD_ID" ]; then
  printf '[%s] Missing local Next bundle; attempting one automatic rebuild\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
  if "$REPO/mac-app/run-local-stack.sh" >> "$STATE_DIR/desktop-service.out.log" 2>&1; then
    printf '[%s] Automatic rebuild succeeded; starting service\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.out.log"
  else
    printf '[%s] Automatic rebuild failed; see build.log and desktop-service.out.log\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
    exit 1
  fi
fi

next_pid=""
worker_pid=""
poller_pid=""

cleanup_children() {
  [ -z "$next_pid" ] || pkill -P "$next_pid" >/dev/null 2>&1 || true
  [ -z "$worker_pid" ] || pkill -P "$worker_pid" >/dev/null 2>&1 || true
  [ -z "$poller_pid" ] || pkill -P "$poller_pid" >/dev/null 2>&1 || true
  [ -z "$next_pid" ] || kill "$next_pid" >/dev/null 2>&1 || true
  [ -z "$worker_pid" ] || kill "$worker_pid" >/dev/null 2>&1 || true
  [ -z "$poller_pid" ] || kill "$poller_pid" >/dev/null 2>&1 || true
}

trap 'cleanup_children; exit 0' INT TERM HUP
trap cleanup_children EXIT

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

ensure_database() {
  if ! docker info >/dev/null 2>&1; then
    open -gja Docker >/dev/null 2>&1 || true
    for _ in $(seq 1 90); do
      docker info >/dev/null 2>&1 && break
      sleep 2
    done
  fi
  docker info >/dev/null 2>&1 || return 1
  docker compose -f mac-app/docker-compose.local.yml up -d >/dev/null 2>&1 || return 1
  for _ in $(seq 1 30); do
    if docker compose -f mac-app/docker-compose.local.yml exec -T postgres pg_isready -U nexus -d nexus >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

run_pair() {
  pkill -f "$REPO/worker/node_modules/tsx.*src/index.ts" >/dev/null 2>&1 || true
  pkill -f "$STATE_DIR/worker-profile/.*-stagehand" >/dev/null 2>&1 || true
  "$REPO/node_modules/.bin/next" start --hostname 127.0.0.1 --port "$APP_PORT" >> "$STATE_DIR/next.log" 2>&1 &
  next_pid=$!

  sleep 1
  if ! kill -0 "$next_pid" >/dev/null 2>&1; then
    printf '[%s] Next.js exited during startup; see next.log\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
    next_pid=""
    return 1
  fi

  (
    export APP_URL="$APP_URL"
    export WORKER_SECRET="$WORKER_SECRET"
    cd "$REPO"
    exec "$REPO/node_modules/.bin/tsx" mac-app/telegram-poller.ts
  ) >> "$STATE_DIR/poller.log" 2>&1 &
  poller_pid=$!

  local_app_url="$APP_URL"
  local_database_url="$DATABASE_URL"
  local_worker_secret="$WORKER_SECRET"
  (
    set -a
    [ -f worker/.env ] && source worker/.env
    set +a
    export APP_URL="$local_app_url"
    export DATABASE_URL="$local_database_url"
    export WORKER_SECRET="$local_worker_secret"
    export USER_DATA_DIR="$STATE_DIR/worker-profile"
    export SKYVERN_LOCAL_MANAGED=true
    export SKYVERN_LOCAL_IDLE_MS="${SKYVERN_LOCAL_IDLE_MS:-300000}"
    cd worker
    exec "$REPO/worker/node_modules/.bin/tsx" src/index.ts
  ) >> "$STATE_DIR/worker.log" 2>&1 &
  worker_pid=$!

  while kill -0 "$next_pid" >/dev/null 2>&1 && kill -0 "$worker_pid" >/dev/null 2>&1 && kill -0 "$poller_pid" >/dev/null 2>&1; do
    if ! docker compose -f mac-app/docker-compose.local.yml exec -T postgres pg_isready -U nexus -d nexus >/dev/null 2>&1; then
      break
    fi
    sleep 5
  done
  pkill -P "$next_pid" >/dev/null 2>&1 || true
  pkill -P "$worker_pid" >/dev/null 2>&1 || true
  pkill -P "$poller_pid" >/dev/null 2>&1 || true
  kill "$next_pid" "$worker_pid" "$poller_pid" >/dev/null 2>&1 || true
  wait "$next_pid" "$worker_pid" "$poller_pid" >/dev/null 2>&1 || true
  next_pid=""
  worker_pid=""
  poller_pid=""
}

restart_backoff=3
max_backoff=60
while true; do
  until ensure_database; do
    printf '[%s] Waiting for Docker/Postgres\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
    sleep 10
  done
  run_pair
  printf '[%s] API/worker/poller trio exited; restarting in %ss (logs preserved)\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$restart_backoff" >> "$STATE_DIR/desktop-service.err.log"
  sleep "$restart_backoff"
  restart_backoff=$(( restart_backoff * 2 ))
  [ "$restart_backoff" -gt "$max_backoff" ] && restart_backoff=$max_backoff
done
