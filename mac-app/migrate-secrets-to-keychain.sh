#!/usr/bin/env bash
set -euo pipefail

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STATE_DIR="${NEXUS_STATE_DIR:-${HOME:?}/.nexus-data}"
RUNTIME_ENV="$STATE_DIR/runtime.env"
SERVICE="${NEXUS_KEYCHAIN_SERVICE:-com.nexus.desktop.secret}"
BACKUP="$STATE_DIR/backups/runtime.env.$(date +%Y%m%d-%H%M%S).bak"

[ -f "$RUNTIME_ENV" ] || exit 0
mkdir -p "$(dirname "$BACKUP")"
cp "$RUNTIME_ENV" "$BACKUP"
chmod 600 "$BACKUP"

SECRET_NAMES=(
  NEXUS_CAPABILITY_PRIVATE_KEY NEXUS_CAPABILITY_PUBLIC_KEY
  WORKER_SECRET APP_ENCRYPTION_KEY NEXUS_DESKTOP_BOOTSTRAP_TOKEN NEXUS_SESSION_SECRET
  GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET AI_GATEWAY_API_KEY
  OPENROUTER_API_KEY OPENAI_API_KEY SKYVERN_API_KEY TELEGRAM_BOT_TOKEN
)

set -a
# shellcheck disable=SC1090
source "$RUNTIME_ENV"
set +a

for name in "${SECRET_NAMES[@]}"; do
  value="${!name:-}"
  [ -n "$value" ] || continue
  # Migration is one-way. Once an account exists, stale .env.local/runtime.env
  # values must never overwrite a rotated Keychain value on a later launch.
  existing="$(/usr/bin/security find-generic-password -s "$SERVICE" -a "$name" -w 2>/dev/null || true)"
  [ -n "$existing" ] && continue
  /usr/bin/security add-generic-password -U -s "$SERVICE" -a "$name" -w "$value" >/dev/null
done
unset existing

# Required local channel secrets are generated independently. Reusing
# WORKER_SECRET for cookies or native UI auth would turn one compromise into
# every local privilege at once.
for name in WORKER_SECRET APP_ENCRYPTION_KEY NEXUS_DESKTOP_BOOTSTRAP_TOKEN NEXUS_SESSION_SECRET; do
  value="$(/usr/bin/security find-generic-password -s "$SERVICE" -a "$name" -w 2>/dev/null || true)"
  if [ -z "$value" ]; then
    case "$name" in
      APP_ENCRYPTION_KEY) value="$(/usr/bin/openssl rand -base64 32)" ;;
      *) value="$(/usr/bin/openssl rand -hex 32)" ;;
    esac
    /usr/bin/security add-generic-password -U -s "$SERVICE" -a "$name" -w "$value" >/dev/null
  fi
done
unset name value

tmp="$RUNTIME_ENV.tmp"
awk '
  BEGIN {
    split("NEXUS_CAPABILITY_PRIVATE_KEY NEXUS_CAPABILITY_PUBLIC_KEY WORKER_SECRET APP_ENCRYPTION_KEY NEXUS_DESKTOP_BOOTSTRAP_TOKEN NEXUS_SESSION_SECRET GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET AI_GATEWAY_API_KEY OPENROUTER_API_KEY OPENAI_API_KEY SKYVERN_API_KEY TELEGRAM_BOT_TOKEN", keys, " ");
    for (i in keys) secret[keys[i]] = 1;
  }
  !secret[$1]
' FS='=' "$RUNTIME_ENV" > "$tmp"
mv "$tmp" "$RUNTIME_ENV"
chmod 600 "$RUNTIME_ENV"
rm -f "$BACKUP"
printf 'Migrated secrets to macOS Keychain and removed plaintext values from runtime.env.\n'
