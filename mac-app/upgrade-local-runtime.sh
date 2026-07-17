#!/usr/bin/env bash
set -euo pipefail
set +x

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STATE_DIR="${NEXUS_STATE_DIR:-${HOME:?}/.nexus-data}"
APP_PORT="${NEXUS_LOCAL_PORT:-3210}"
APP_URL="http://127.0.0.1:$APP_PORT"
DATABASE_URL="file:$STATE_DIR/nexus-v3.db"
LAUNCH_LABEL="${NEXUS_LAUNCH_LABEL:-com.nexus.desktop.local}"
AGENT_CRON_LABEL="${NEXUS_AGENT_CRON_LABEL:-com.nexus.agent-cron}"
LAUNCH_AGENT="${HOME:?}/Library/LaunchAgents/${LAUNCH_LABEL}.plist"
AGENT_CRON_PLIST="${HOME:?}/Library/LaunchAgents/${AGENT_CRON_LABEL}.plist"
PAUSE_FILE="$STATE_DIR/paused"
DRAIN_FILE="$STATE_DIR/draining"

[ "${NEXUS_UPGRADE_CONFIRMED:-}" = "YES" ] || {
  echo "Set NEXUS_UPGRADE_CONFIRMED=YES for an explicit, operator-initiated upgrade." >&2
  exit 77
}

mkdir -p "$STATE_DIR/upgrades"
umask 077
lock="$STATE_DIR/upgrade.lock"
if ! mkdir "$lock" 2>/dev/null; then
  owner="$(sed -n '1p' "$lock/pid" 2>/dev/null || true)"
  if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
    echo "Another Nexus upgrade is already running (pid $owner): $lock" >&2
    exit 73
  fi
  rm -f "$lock/pid"
  rmdir "$lock" 2>/dev/null || {
    echo "Could not reconcile stale upgrade lock: $lock" >&2
    exit 73
  }
  mkdir "$lock"
fi
printf '%s\n' "$$" > "$lock/pid"

completed=false
abort_safely() {
  rm -f "$lock/pid"
  rmdir "$lock" 2>/dev/null || true
  if [ "$completed" != "true" ]; then
    printf 'upgrade interrupted at %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$PAUSE_FILE"
    chmod 600 "$PAUSE_FILE"
  fi
}
trap abort_safely EXIT INT TERM HUP

"$REPO/scripts/verify-source-hygiene.sh"

printf 'upgrade drain started at %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DRAIN_FILE"
chmod 600 "$DRAIN_FILE"

# Draining is database-observed, so an API restart cannot make in-flight work
# disappear from the decision. No new worker claims start while the marker is
# present.
drain_deadline="$(( $(date +%s) + ${NEXUS_DRAIN_TIMEOUT_SECONDS:-300} ))"
while :; do
  active="$(
    /usr/bin/sqlite3 "$STATE_DIR/nexus-v3.db" \
      "SELECT COUNT(*) FROM \"ApplyTask\"
       WHERE status IN ('PREPARING','BROWSER_RUNNING')
         AND lease_until IS NOT NULL
         AND julianday(lease_until) > julianday('now');" \
      2>/dev/null || printf '1'
  )"
  [ "$active" = "0" ] && break
  if [ "$(date +%s)" -ge "$drain_deadline" ]; then
    echo "Upgrade drain timed out with $active active task(s); runtime remains paused." >&2
    exit 75
  fi
  sleep 2
done

printf 'upgrade paused at %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$PAUSE_FILE"
chmod 600 "$PAUSE_FILE"

# Load release identity only after the normal desktop environment has loaded.
export DATABASE_URL NEXUS_STATE_DIR="$STATE_DIR" NEXUS_DESKTOP_RUNTIME=true \
  NEXUS_LOCAL_PORT="$APP_PORT" NEXUS_LAUNCH_LABEL="$LAUNCH_LABEL" \
  NEXUS_AGENT_CRON_LABEL="$AGENT_CRON_LABEL"
# Readiness is private. The upgrade coordinator authenticates through the same
# independent machine capability as the supervised worker.
# shellcheck disable=SC1091
. "$REPO/mac-app/load-keychain-secrets.sh"
[ -n "${WORKER_SECRET:-}" ] || {
  echo "Worker capability is missing from Keychain; upgrade cannot verify readiness." >&2
  exit 1
}
backup="$(
  NEXUS_REPO="$REPO" NEXUS_STATE_DIR="$STATE_DIR" \
    "$REPO/mac-app/backup-local-data.sh"
)"
[ -f "$backup" ] || { echo "Verified pre-upgrade backup was not created" >&2; exit 1; }

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
rollback_dir="$STATE_DIR/upgrades/$stamp"
mkdir -p "$rollback_dir"
if [ -d "$REPO/.next-local" ]; then
  /usr/bin/ditto "$REPO/.next-local" "$rollback_dir/.next-local"
fi
cp "$backup" "$backup.sha256" "$backup.manifest.json" "$rollback_dir/"

rollback() {
  echo "Upgrade readiness failed; restoring verified database and previous bundle." >&2
  printf 'rollback started at %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$PAUSE_FILE"
  chmod 600 "$PAUSE_FILE"
  launchctl bootout "gui/$(id -u)" "$LAUNCH_AGENT" >/dev/null 2>&1 || true
  for _ in $(seq 1 40); do
    lsof -nP -iTCP:"$APP_PORT" -sTCP:LISTEN >/dev/null 2>&1 || break
    sleep 0.25
  done
  NEXUS_RESTORE_CONFIRMED=YES NEXUS_REPO="$REPO" NEXUS_STATE_DIR="$STATE_DIR" \
    "$REPO/mac-app/restore-local-data.sh" --restore "$backup" >/dev/null
  if [ -d "$rollback_dir/.next-local" ]; then
    rm -rf "$REPO/.next-local"
    /usr/bin/ditto "$rollback_dir/.next-local" "$REPO/.next-local"
  fi
  rm -f "$DRAIN_FILE"
  # This removal is authorized by the explicit confirmation at script entry;
  # no startup/service path ever removes the global pause marker.
  rm -f "$PAUSE_FILE"
  launchctl bootstrap "gui/$(id -u)" "$LAUNCH_AGENT" >/dev/null 2>&1 || true
  launchctl kickstart -k "gui/$(id -u)/$LAUNCH_LABEL" >/dev/null 2>&1 || true
}

# Explicit operator authorization permits this script—not startup—to lift the
# pause for the controlled build. The drain marker still prevents queue claims.
rm -f "$PAUSE_FILE"
if ! NEXUS_FORCE_BUILD=1 NEXUS_REPO="$REPO" NEXUS_STATE_DIR="$STATE_DIR" \
  NEXUS_LOCAL_PORT="$APP_PORT" NEXUS_LAUNCH_LABEL="$LAUNCH_LABEL" \
  NEXUS_AGENT_CRON_LABEL="$AGENT_CRON_LABEL" \
  "$REPO/mac-app/run-local-stack.sh"; then
  rollback
  exit 1
fi

# First require every readiness check except the intentional drain hold.
pre_ready=false
for _ in $(seq 1 90); do
  response="$(curl -sS -H "Authorization: Bearer $WORKER_SECRET" \
    "$APP_URL/api/readiness" 2>/dev/null || true)"
  if printf '%s' "$response" | node -e '
    let value = "";
    process.stdin.on("data", (chunk) => { value += chunk; });
    process.stdin.on("end", () => {
      try {
        const body = JSON.parse(value);
        const checks = Array.isArray(body.checks) ? body.checks : [];
        process.exit(checks.length > 0 && checks.every((check) => check.name === "kill_switch" || check.ok === true) ? 0 : 1);
      } catch { process.exit(1); }
    });
  '; then
    pre_ready=true
    break
  fi
  sleep 1
done
if [ "$pre_ready" != "true" ]; then
  rollback
  exit 1
fi

rm -f "$DRAIN_FILE"
ready=false
for _ in $(seq 1 45); do
  if curl -fsS -H "Authorization: Bearer $WORKER_SECRET" \
    "$APP_URL/api/readiness" >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != "true" ]; then
  rollback
  exit 1
fi

completed=true
rm -f "$lock/pid"
rmdir "$lock"
trap - EXIT INT TERM HUP
release_id=""
if [ -f "$STATE_DIR/release.json" ]; then
  release_id="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$STATE_DIR/release.json','utf8')).releaseId || '')")"
fi
printf '{"ok":true,"release":"%s","backup":"%s"}\n' "$release_id" "$backup"
