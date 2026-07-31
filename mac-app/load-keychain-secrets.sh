#!/usr/bin/env bash
# Source this file after runtime.env. Explicit test/development values win, but
# the packaged desktop runtime always replaces them from Keychain.

NEXUS_KEYCHAIN_SERVICE="${NEXUS_KEYCHAIN_SERVICE:-com.nexus.desktop.secret}"
NEXUS_SECRET_NAMES=(
  WORKER_SECRET APP_ENCRYPTION_KEY NEXUS_DESKTOP_BOOTSTRAP_TOKEN NEXUS_SESSION_SECRET
  GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET AI_GATEWAY_API_KEY
  SKYVERN_API_KEY TELEGRAM_BOT_TOKEN
)

for secret_name in "${NEXUS_SECRET_NAMES[@]}"; do
  # Tests and explicit development shells may inject values. The packaged
  # desktop runtime, however, always treats Keychain as the source of truth.
  if [ "${NEXUS_DESKTOP_RUNTIME:-false}" != "true" ] && [ -n "${!secret_name:-}" ]; then
    continue
  fi
  secret_value="$(/usr/bin/security find-generic-password -s "$NEXUS_KEYCHAIN_SERVICE" -a "$secret_name" -w 2>/dev/null || true)"
  if [ -n "$secret_value" ]; then
    # Strip accidental surrounding quotes that may have been stored with the value
    secret_value="${secret_value#\'}"
    secret_value="${secret_value%\'}"
    printf -v "$secret_name" '%s' "$secret_value"
    export "$secret_name"
  elif [ "${NEXUS_DESKTOP_RUNTIME:-false}" = "true" ]; then
    unset "$secret_name"
  fi
done
unset secret_name secret_value
