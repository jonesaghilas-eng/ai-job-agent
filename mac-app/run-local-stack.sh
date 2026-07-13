#!/usr/bin/env bash
set -euo pipefail

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STATE_DIR="$REPO/.nexus-local"
RUNTIME_ENV="$STATE_DIR/runtime.env"
APP_PORT="${NEXUS_LOCAL_PORT:-3210}"
APP_URL="http://127.0.0.1:${APP_PORT}"
DATABASE_URL="file:$STATE_DIR/nexus-v3.db"
LAUNCH_LABEL="com.nexus.desktop.local"

# Load .env.local only for local development; desktop launchd sets these explicitly.
if [ -f "$REPO/.env.local" ]; then
  # shellcheck disable=SC1090
  set -a
  # shellcheck disable=SC1090
  source "$REPO/.env.local"
  set +a
fi

if [ -z "${NEXUS_LOCAL_USER_EMAIL:-}" ] || [ -z "${NEXUS_LOCAL_USER_NAME:-}" ]; then
  echo "Missing required local identity. Set NEXUS_LOCAL_USER_EMAIL and NEXUS_LOCAL_USER_NAME in .env.local or in the launch environment." >&2
  exit 1
fi

LOCAL_EMAIL="$NEXUS_LOCAL_USER_EMAIL"
LOCAL_NAME="$NEXUS_LOCAL_USER_NAME"
LAUNCH_AGENT="$HOME/Library/LaunchAgents/${LAUNCH_LABEL}.plist"
LEGACY_HUB="$HOME/Library/LaunchAgents/com.nexus.hub.plist"
AGENT_CRON_LABEL="com.nexus.agent-cron"
AGENT_CRON_PLIST="$HOME/Library/LaunchAgents/${AGENT_CRON_LABEL}.plist"

mkdir -p "$STATE_DIR"
umask 077

BUILD_LOCK="$STATE_DIR/build.lock"
BUILD_LOCK_TIMEOUT=900
if [ -f "$BUILD_LOCK" ]; then
  lock_age=$(($(date +%s) - $(stat -f%m "$BUILD_LOCK" 2>/dev/null || stat -c%Y "$BUILD_LOCK" 2>/dev/null || echo 0)))
  if [ "$lock_age" -lt "$BUILD_LOCK_TIMEOUT" ]; then
    echo "Another build is already in progress (lock age ${lock_age}s). Waiting..." >&2
    for _ in $(seq 1 60); do
      sleep 5
      [ -f "$BUILD_LOCK" ] || break
    done
    if [ -f "$BUILD_LOCK" ]; then
      echo "Build lock still held after 5 minutes; removing stale lock." >&2
      rm -f "$BUILD_LOCK"
    fi
  else
    echo "Removing stale build lock (${lock_age}s old)." >&2
    rm -f "$BUILD_LOCK"
  fi
fi
touch "$BUILD_LOCK"
# shellcheck disable=SC2064
trap "rm -f '$BUILD_LOCK'" EXIT INT TERM HUP

if [ ! -f "$RUNTIME_ENV" ]; then
  printf 'WORKER_SECRET=%s\n' "$(openssl rand -hex 32)" > "$RUNTIME_ENV"
  printf 'APP_ENCRYPTION_KEY=%s\n' "$(openssl rand -base64 32)" >> "$RUNTIME_ENV"
fi

# shellcheck disable=SC1090
source "$RUNTIME_ENV"
# shellcheck disable=SC1091
source "$REPO/mac-app/load-keychain-secrets.sh"

export PATH="/usr/local/bin:/opt/homebrew/bin:/Applications/Docker.app/Contents/Resources/bin:$PATH"
export DATABASE_URL APP_URL WORKER_SECRET APP_ENCRYPTION_KEY
: "${GOOGLE_CLIENT_ID:=}"
: "${GOOGLE_CLIENT_SECRET:=}"
: "${AI_GATEWAY_API_KEY:=}"
: "${OPENROUTER_API_KEY:=}"
: "${BROWSERBASE_API_KEY:=}"
: "${BROWSERBASE_PROJECT_ID:=}"
: "${OPENAI_API_KEY:=}"
: "${PG_POOL_MAX:=5}"
export GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET AI_GATEWAY_API_KEY OPENROUTER_API_KEY
export BROWSERBASE_API_KEY BROWSERBASE_PROJECT_ID OPENAI_API_KEY
export PG_POOL_MAX
export NEXUS_LOCAL_MODE=true
export NEXUS_LOCAL_USER_EMAIL="$LOCAL_EMAIL"
export NEXUS_LOCAL_USER_NAME="$LOCAL_NAME"
export NEXT_PUBLIC_NEXUS_LOCAL_MODE=true
export NEXT_PUBLIC_NEXUS_LOCAL_USER_EMAIL="$LOCAL_EMAIL"
export NEXT_PUBLIC_NEXUS_LOCAL_USER_NAME="$LOCAL_NAME"

cd "$REPO"

# Stop any previously running stack before rebuilding, so that `next build` does
# not detect a concurrent `next-server` or `next build` process and fail.
launchctl bootout "gui/$(id -u)" "$LEGACY_HUB" >/dev/null 2>&1 || true
launchctl bootout "gui/$(id -u)" "$LAUNCH_AGENT" >/dev/null 2>&1 || true
launchctl bootout "gui/$(id -u)" "$AGENT_CRON_PLIST" >/dev/null 2>&1 || true
pkill -f "next build" >/dev/null 2>&1 || true
pkill -f "next-server" >/dev/null 2>&1 || true
pkill -f "$REPO/mac-app/nexus-desktop-service.sh" >/dev/null 2>&1 || true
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
for pid in $(lsof -nP -tiTCP:"$APP_PORT" -sTCP:LISTEN 2>/dev/null || true); do
  kill -9 "$pid" >/dev/null 2>&1 || true
done

if [ -f "$STATE_DIR/paused" ]; then
  mv "$STATE_DIR/paused" "$STATE_DIR/paused.disabled.$(date '+%Y%m%d-%H%M%S')"
fi

if [ ! -f "$STATE_DIR/nexus-v3.db" ]; then
  # Fresh database: create an empty SQLite file and apply the deterministic
  # migration baseline. `apply-local-migrations.sh` creates the ledger table
  # and runs 000_baseline_schema.sql, then 001-005 etc.
  touch "$STATE_DIR/nexus-v3.db"
else
  "$REPO/mac-app/backup-local-data.sh"
fi
"$REPO/mac-app/apply-local-migrations.sh" >/dev/null

if ! npx tsx mac-app/sync-local-integrations.ts > "$STATE_DIR/integrations.log" 2>&1; then
  printf '[%s] Skyvern integration sync skipped; see integrations.log\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
fi

needs_build=1
if [ -f "$REPO/.next-local/BUILD_ID" ] && [ "${NEXUS_FORCE_BUILD:-}" != "1" ] && [ "${NEXUS_FORCE_BUILD:-}" != "true" ]; then
  needs_build=0
  if find app components lib prisma -type f -newer "$REPO/.next-local/BUILD_ID" -print -quit | grep -q .; then
    needs_build=1
  elif [ next.config.ts -nt "$REPO/.next-local/BUILD_ID" ] || [ package.json -nt "$REPO/.next-local/BUILD_ID" ]; then
    needs_build=1
  fi
fi
if [ "$needs_build" = "0" ]; then
  printf '[%s] Using existing .next-local bundle; set NEXUS_FORCE_BUILD=1 to rebuild\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.out.log"
else
  # Next's generated type graph is not portable across interrupted restores or
  # framework upgrades. A forced desktop rebuild must start from a clean output
  # directory; persisted user data lives in SQLite, never in `.next-local`.
  rm -rf "$REPO/.next-local"
  env \
    DATABASE_URL="$DATABASE_URL" APP_URL="$APP_URL" WORKER_SECRET="$WORKER_SECRET" APP_ENCRYPTION_KEY="$APP_ENCRYPTION_KEY" \
    NEXUS_LOCAL_MODE=true NEXUS_LOCAL_USER_EMAIL="$LOCAL_EMAIL" NEXUS_LOCAL_USER_NAME="$LOCAL_NAME" \
    NEXT_PUBLIC_NEXUS_LOCAL_MODE=true NEXT_PUBLIC_NEXUS_LOCAL_USER_EMAIL="$LOCAL_EMAIL" NEXT_PUBLIC_NEXUS_LOCAL_USER_NAME="$LOCAL_NAME" \
    npm run build > "$STATE_DIR/build.log" 2>&1
fi

if [ ! -f "$REPO/.next-local/BUILD_ID" ]; then
  echo 'Local Next.js bundle missing after build. See build.log' >&2
  exit 1
fi

# Next.js standalone output does not automatically copy static/public into the
# standalone directory. Without this, all CSS/JS/font requests 404 and the UI
# renders as unstyled, broken HTML.
STANDALONE_DIR="$REPO/.next-local/standalone/.next-local"
if [ -d "$REPO/.next-local/standalone" ]; then
  rm -rf "$STANDALONE_DIR/static" "$REPO/.next-local/standalone/public"
  cp -R "$REPO/.next-local/static" "$STANDALONE_DIR/static"
  if [ -d "$REPO/public" ]; then
    cp -R "$REPO/public" "$REPO/.next-local/standalone/public"
  fi
fi

printf 'desktop\n' > "$STATE_DIR/next-build-mode"

mkdir -p "$HOME/Library/LaunchAgents"
launchctl bootout "gui/$(id -u)" "$LEGACY_HUB" >/dev/null 2>&1 || true
sed "s|__NEXUS_REPO__|$REPO|g" "$REPO/mac-app/${LAUNCH_LABEL}.plist" > "$LAUNCH_AGENT"
launchctl bootout "gui/$(id -u)" "$LAUNCH_AGENT" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$LAUNCH_AGENT"
launchctl kickstart -k "gui/$(id -u)/$LAUNCH_LABEL"

sed "s|__NEXUS_REPO__|$REPO|g" "$REPO/mac-app/${AGENT_CRON_LABEL}.plist" > "$AGENT_CRON_PLIST"
launchctl bootout "gui/$(id -u)" "$AGENT_CRON_PLIST" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$AGENT_CRON_PLIST"

docker compose -f skyvern-local/docker-compose.yml stop skyvern skyvern-ui postgres >/dev/null 2>&1 || true

for _ in $(seq 1 45); do
  if curl -fsS "$APP_URL/api/health" >/dev/null 2>&1; then
    printf '%s\n' "$APP_URL"
    exit 0
  fi
  sleep 1
done

echo "Nexus Desktop did not become ready. See $STATE_DIR/next.log" >&2
exit 1
