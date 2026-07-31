#!/usr/bin/env bash
set -euo pipefail

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
PACKAGED_RUNTIME=false
[ ! -f "$REPO/.nexus-packaged-runtime" ] || PACKAGED_RUNTIME=true
STATE_DIR="${NEXUS_STATE_DIR:-${HOME:?}/.nexus-data}"
RUNTIME_ENV="$STATE_DIR/runtime.env"
APP_PORT="${NEXUS_LOCAL_PORT:-3210}"
APP_URL="http://127.0.0.1:${APP_PORT}"
DATABASE_URL="file:$STATE_DIR/nexus-v3.db"
AUTO_SOURCE_ENABLED="${AUTO_SOURCE_ENABLED:-false}"
AUTO_TRIGGER_EVERY_MS="${AUTO_TRIGGER_EVERY_MS:-0}"
LAUNCH_LABEL="${NEXUS_LAUNCH_LABEL:-com.nexus.desktop.local}"
AGENT_CRON_LABEL="${NEXUS_AGENT_CRON_LABEL:-com.nexus.agent-cron}"
ISOLATED_RUNTIME="${NEXUS_ISOLATED_RUNTIME:-false}"
IN_SERVICE_BOOTSTRAP="${NEXUS_IN_SERVICE_BOOTSTRAP:-false}"
if [ "$LAUNCH_LABEL" != "com.nexus.desktop.local" ]; then
  ISOLATED_RUNTIME=true
fi
export NEXUS_DESKTOP_RUNTIME=true

# Load .env.local only for local development; desktop launchd sets these explicitly.
if [ "$PACKAGED_RUNTIME" != "true" ] && [ -f "$REPO/.env.local" ]; then
  # shellcheck disable=SC1090
  set -a
  # shellcheck disable=SC1090
  source "$REPO/.env.local"
  set +a
fi
KEYCHAIN_SERVICE="${NEXUS_KEYCHAIN_SERVICE:-com.nexus.desktop.secret}"

LAUNCH_AGENT="${HOME:?}/Library/LaunchAgents/${LAUNCH_LABEL}.plist"
LEGACY_HUB="${HOME:?}/Library/LaunchAgents/com.nexus.hub.plist"
AGENT_CRON_PLIST="${HOME:?}/Library/LaunchAgents/${AGENT_CRON_LABEL}.plist"

mkdir -p "$STATE_DIR"
umask 077

PAUSE_FILE="$STATE_DIR/paused"
if [ -f "$PAUSE_FILE" ]; then
  echo "Nexus execution is paused by $PAUSE_FILE; control-plane build, migration and startup will continue." >&2
  echo "The startup path will not clear the kill-switch or start automation." >&2
fi

BUILD_LOCK="$STATE_DIR/build.lock"
BUILD_LOCK_TIMEOUT=900
BUILD_LOCK_OWNED=false

release_build_lock() {
  [ "$BUILD_LOCK_OWNED" = "true" ] || return 0
  [ "$(sed -n '1p' "$BUILD_LOCK" 2>/dev/null || true)" = "$$" ] || return 0
  rm -f "$BUILD_LOCK"
}

acquire_build_lock() {
  local owner_pid lock_age

  # noclobber makes creation atomic. The previous touch-based lock was empty,
  # so a second desktop shell could not distinguish a live build from stale
  # state and eventually deleted the first shell's lock mid-build.
  if (set -C; printf '%s\n' "$$" > "$BUILD_LOCK") 2>/dev/null; then
    BUILD_LOCK_OWNED=true
    return 0
  fi

  for _ in $(seq 1 60); do
    owner_pid="$(sed -n '1p' "$BUILD_LOCK" 2>/dev/null || true)"
    if [[ "$owner_pid" =~ ^[0-9]+$ ]] && kill -0 "$owner_pid" 2>/dev/null; then
      echo "Another Nexus build is active (pid ${owner_pid}). Waiting..." >&2
      sleep 5
      continue
    fi

    lock_age=$(($(date +%s) - $(stat -f%m "$BUILD_LOCK" 2>/dev/null || stat -c%Y "$BUILD_LOCK" 2>/dev/null || echo 0)))
    # A freshly-created empty lock can exist for the instant before its owner
    # writes the PID. Give it one normal polling interval before recovery.
    if [ "$lock_age" -lt 5 ]; then
      sleep 5
      continue
    fi

    echo "Recovering stale Nexus build lock (pid ${owner_pid:-unknown}, age ${lock_age}s)." >&2
    rm -f "$BUILD_LOCK"
    if (set -C; printf '%s\n' "$$" > "$BUILD_LOCK") 2>/dev/null; then
      BUILD_LOCK_OWNED=true
      return 0
    fi
  done

  echo "Another Nexus build is still active; refusing to replace its lock." >&2
  return 75
}

acquire_build_lock
# shellcheck disable=SC2064
trap 'release_build_lock' EXIT INT TERM HUP

if [ ! -f "$RUNTIME_ENV" ]; then
  : > "$RUNTIME_ENV"
  chmod 600 "$RUNTIME_ENV"
fi

# Import any legacy plaintext values, generate independent channel secrets and
# remove all secret assignments from runtime.env before the service starts.
NEXUS_STATE_DIR="$STATE_DIR" NEXUS_DESKTOP_RUNTIME=true \
  "$REPO/mac-app/migrate-secrets-to-keychain.sh" >/dev/null

# A developer .env.local may contain a legacy identity, but runtime.env is the
# only desktop tenant source of truth. Fresh state receives a device-local,
# non-deliverable identifier below.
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

if [ -z "${NEXUS_LOCAL_USER_EMAIL:-}" ]; then
  # This is a persisted tenant identifier, never an application/contact fact.
  # Applicant email remains a separately verified CandidateFact.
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

cd "$REPO"

# Stop any previously running stack before rebuilding, so that `next build` does
# not detect a concurrent `next-server` or `next build` process and fail.
if [ "$IN_SERVICE_BOOTSTRAP" != "true" ]; then
  if [ "$ISOLATED_RUNTIME" != "true" ]; then
    launchctl bootout "gui/$(id -u)" "$LEGACY_HUB" >/dev/null 2>&1 || true
  fi
  launchctl bootout "gui/$(id -u)" "$LAUNCH_AGENT" >/dev/null 2>&1 || true
  launchctl bootout "gui/$(id -u)" "$AGENT_CRON_PLIST" >/dev/null 2>&1 || true
  if [ "$ISOLATED_RUNTIME" != "true" ]; then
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
  fi
  for pid in $(lsof -nP -tiTCP:"$APP_PORT" -sTCP:LISTEN 2>/dev/null || true); do
    kill -9 "$pid" >/dev/null 2>&1 || true
  done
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
# Ensure even a first installation has a schema-matching, checksum-verified
# recovery point before it can pass production readiness.
"$REPO/mac-app/backup-local-data.sh" >/dev/null

if [ "${SKYVERN_ENABLED:-false}" = "true" ]; then
  if ! NEXUS_STATE_DIR="$STATE_DIR" "$REPO/mac-app/setup-local-skyvern.sh" > "$STATE_DIR/skyvern-setup.log" 2>&1; then
    printf '[%s] Local Skyvern setup failed; see skyvern-setup.log\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
  elif [ -f "$REPO/bin/sync-local-integrations.mjs" ]; then
    if ! SKYVERN_ENV_FILE="$STATE_DIR/skyvern.env" "$REPO/bin/node" "$REPO/bin/sync-local-integrations.mjs" > "$STATE_DIR/integrations.log" 2>&1; then
      printf '[%s] Skyvern integration sync skipped; see integrations.log\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
    fi
  elif ! SKYVERN_ENV_FILE="$STATE_DIR/skyvern.env" npx tsx mac-app/sync-local-integrations.ts > "$STATE_DIR/integrations.log" 2>&1; then
    printf '[%s] Skyvern integration sync skipped; see integrations.log\n' "$(date '+%Y-%m-%d %H:%M:%S')" >> "$STATE_DIR/desktop-service.err.log"
  fi
fi

needs_build=1
if [ "$PACKAGED_RUNTIME" = "true" ]; then
  needs_build=0
elif [ -f "$REPO/.next-local/BUILD_ID" ] && [ "${NEXUS_FORCE_BUILD:-}" != "1" ] && [ "${NEXUS_FORCE_BUILD:-}" != "true" ]; then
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
  if [ "$PACKAGED_RUNTIME" = "true" ]; then
    echo "Packaged runtime is immutable and cannot build missing application files." >&2
    exit 1
  fi
  # Next's generated type graph is not portable across interrupted restores or
  # framework upgrades. A forced desktop rebuild must start from a clean output
  # directory; persisted user data lives in SQLite, never in `.next-local`.
  rm -rf "$REPO/.next-local"
  env \
    DATABASE_URL="$DATABASE_URL" APP_URL="$APP_URL" WORKER_SECRET="$WORKER_SECRET" APP_ENCRYPTION_KEY="$APP_ENCRYPTION_KEY" \
    NEXUS_DESKTOP_BOOTSTRAP_TOKEN="$NEXUS_DESKTOP_BOOTSTRAP_TOKEN" NEXUS_SESSION_SECRET="$NEXUS_SESSION_SECRET" \
    NEXUS_LOCAL_MODE=true NEXUS_DESKTOP_RUNTIME=true NEXUS_LOCAL_USER_EMAIL="$LOCAL_EMAIL" NEXUS_LOCAL_USER_NAME="$LOCAL_NAME" \
    NEXT_PUBLIC_NEXUS_LOCAL_MODE=true \
    npm run build > "$STATE_DIR/build.log" 2>&1
fi

if [ "$PACKAGED_RUNTIME" = "true" ]; then
  NEXT_BUILD_ID="$REPO/.next-local/standalone/.next-local/BUILD_ID"
else
  NEXT_BUILD_ID="$REPO/.next-local/BUILD_ID"
fi
if [ ! -f "$NEXT_BUILD_ID" ]; then
  echo "Local Next.js bundle missing after build: $NEXT_BUILD_ID. See build.log" >&2
  exit 1
fi

release_manifest_tmp="$STATE_DIR/release.json.tmp.$$"
printf '%s\n' \
  "{\"releaseId\":\"$NEXUS_RELEASE_ID\",\"commitId\":\"$NEXUS_BUILD_SHA\",\"schemaVersion\":\"$NEXUS_SCHEMA_VERSION\",\"schemaHash\":\"$NEXUS_SCHEMA_HASH\",\"configHash\":\"$NEXUS_CONFIG_HASH\",\"dependencyHash\":\"$NEXUS_DEPENDENCY_HASH\"}" \
  > "$release_manifest_tmp"
chmod 600 "$release_manifest_tmp"
mv "$release_manifest_tmp" "$STATE_DIR/release.json"

# Development builds must copy static/public into the standalone directory.
# A packaged runtime already contains those files inside its signed immutable
# bundle; mutating or looking for build-only source directories there would
# both break code signing and make the packaged app fail at first launch.
STANDALONE_DIR="$REPO/.next-local/standalone/.next-local"
if [ "$PACKAGED_RUNTIME" = "true" ]; then
  [ -d "$STANDALONE_DIR/static" ] \
    || { echo "Packaged static assets are missing from the immutable runtime." >&2; exit 1; }
  if [ -d "$REPO/public" ]; then
    echo "Packaged runtime unexpectedly contains a mutable top-level public directory." >&2
    exit 1
  fi
elif [ -d "$REPO/.next-local/standalone" ]; then
  rm -rf "$STANDALONE_DIR/static" "$REPO/.next-local/standalone/public"
  cp -R "$REPO/.next-local/static" "$STANDALONE_DIR/static"
  if [ -d "$REPO/public" ]; then
    cp -R "$REPO/public" "$REPO/.next-local/standalone/public"
  fi
fi

printf 'desktop\n' > "$STATE_DIR/next-build-mode"

# When the already-loaded launchd service repairs a missing immutable bundle,
# booting itself out would kill the build child before it can return. In this
# mode the caller continues directly into run_pair() after the verified build.
if [ "$IN_SERVICE_BOOTSTRAP" = "true" ]; then
  printf '%s\n' "$APP_URL"
  exit 0
fi

mkdir -p "$HOME/Library/LaunchAgents"
if [ "$ISOLATED_RUNTIME" != "true" ]; then
  launchctl bootout "gui/$(id -u)" "$LEGACY_HUB" >/dev/null 2>&1 || true
fi
sed \
  -e "s|__NEXUS_REPO__|$REPO|g" \
  -e "s|__NEXUS_STATE_DIR__|$STATE_DIR|g" \
  -e "s|__NEXUS_LOCAL_PORT__|$APP_PORT|g" \
  -e "s|__NEXUS_LAUNCH_LABEL__|$LAUNCH_LABEL|g" \
  -e "s|__NEXUS_AGENT_CRON_LABEL__|$AGENT_CRON_LABEL|g" \
  -e "s|__NEXUS_ISOLATED_RUNTIME__|$ISOLATED_RUNTIME|g" \
  -e "s|__NEXUS_KEYCHAIN_SERVICE__|$KEYCHAIN_SERVICE|g" \
  -e "s|__AUTO_SOURCE_ENABLED__|$AUTO_SOURCE_ENABLED|g" \
  -e "s|__AUTO_TRIGGER_EVERY_MS__|$AUTO_TRIGGER_EVERY_MS|g" \
  "$REPO/mac-app/com.nexus.desktop.local.plist" > "$LAUNCH_AGENT"
launchctl bootout "gui/$(id -u)" "$LAUNCH_AGENT" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$LAUNCH_AGENT"
launchctl kickstart -k "gui/$(id -u)/$LAUNCH_LABEL"

sed \
  -e "s|__NEXUS_REPO__|$REPO|g" \
  -e "s|__NEXUS_STATE_DIR__|$STATE_DIR|g" \
  -e "s|__NEXUS_LOCAL_PORT__|$APP_PORT|g" \
  -e "s|__NEXUS_AGENT_CRON_LABEL__|$AGENT_CRON_LABEL|g" \
  -e "s|__NEXUS_KEYCHAIN_SERVICE__|$KEYCHAIN_SERVICE|g" \
  "$REPO/mac-app/com.nexus.agent-cron.plist" > "$AGENT_CRON_PLIST"
launchctl bootout "gui/$(id -u)" "$AGENT_CRON_PLIST" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$AGENT_CRON_PLIST"

readiness_path="/api/readiness"
if [ -f "$STATE_DIR/paused" ]; then
  # The paused beta still exposes UI and recovery APIs while every execution
  # worker remains stopped.
  readiness_path="/api/health"
elif [ -f "$STATE_DIR/draining" ] && [ "${NEXUS_UPGRADE_CONFIRMED:-}" = "YES" ]; then
  # The upgrade coordinator performs full readiness while this intentional
  # drain hold prevents queue claims, then removes the hold and checks again.
  readiness_path="/api/health"
fi
for _ in $(seq 1 90); do
  if curl -fsS -H "Authorization: Bearer $WORKER_SECRET" \
    "$APP_URL$readiness_path" >/dev/null 2>&1; then
    printf '%s\n' "$APP_URL"
    exit 0
  fi
  sleep 1
done

echo "Nexus Desktop did not become ready at $readiness_path. See $STATE_DIR/next.log" >&2
exit 1
