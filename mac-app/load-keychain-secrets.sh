#!/usr/bin/env bash
# Source this file after runtime.env. Explicit test/development values win, but
# the packaged desktop runtime always replaces them from Keychain.

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
NEXUS_KEYCHAIN_SERVICE="${NEXUS_KEYCHAIN_SERVICE:-com.nexus.desktop.secret}"
NEXUS_SECRET_NAMES=(
  NEXUS_CAPABILITY_PRIVATE_KEY NEXUS_CAPABILITY_PUBLIC_KEY
  WORKER_SECRET APP_ENCRYPTION_KEY NEXUS_DESKTOP_BOOTSTRAP_TOKEN NEXUS_SESSION_SECRET
  GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET AI_GATEWAY_API_KEY
  SKYVERN_API_KEY TELEGRAM_BOT_TOKEN
)

# First-launch Ed25519 capability-key provisioning. The private key is stored in
# the Keychain; the public key is available to the worker through the same
# Keychain. No PEM material is ever written to runtime.env, logs, or the DB.
if [ -x "$REPO/bin/node" ]; then
  NODE_BIN="$REPO/bin/node"
else
  NODE_BIN="/usr/local/bin/node"
  [ -x "$NODE_BIN" ] || NODE_BIN="/opt/homebrew/bin/node"
  [ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node || true)"
fi
if [ -n "$NODE_BIN" ]; then
  NEXUS_KEYCHAIN_PATH="${NEXUS_KEYCHAIN_PATH:-}" \
    "$NODE_BIN" "$REPO/mac-app/provision-capability-key.mjs" >/dev/null 2>&1 || true
fi

# Isolated/test keychains are explicitly supported.
KEYCHAIN_ARGS=()
[ -n "${NEXUS_KEYCHAIN_PATH:-}" ] && KEYCHAIN_ARGS=("$NEXUS_KEYCHAIN_PATH")

for secret_name in "${NEXUS_SECRET_NAMES[@]}"; do
  # Tests and explicit development shells may inject values. The packaged
  # desktop runtime, however, always treats Keychain as the source of truth.
  if [ "${NEXUS_DESKTOP_RUNTIME:-false}" != "true" ] && [ -n "${!secret_name:-}" ]; then
    continue
  fi
  if [ -n "${NEXUS_KEYCHAIN_PATH:-}" ]; then
    secret_value="$(/usr/bin/security find-generic-password -s "$NEXUS_KEYCHAIN_SERVICE" -a "$secret_name" -w "$NEXUS_KEYCHAIN_PATH" 2>/dev/null || true)"
  else
    secret_value="$(/usr/bin/security find-generic-password -s "$NEXUS_KEYCHAIN_SERVICE" -a "$secret_name" -w 2>/dev/null || true)"
  fi
  if [ -n "$secret_value" ]; then
    # Capability keys are stored in Keychain as base64 to avoid multi-line
    # values that `security` would otherwise return as a hex dump. Decode them
    # back into PEM before exporting.
    if [[ "$secret_name" == NEXUS_CAPABILITY_*_KEY ]] && [[ "$secret_value" != -----BEGIN* ]]; then
      secret_value="$(printf '%s' "$secret_value" | base64 -d 2>/dev/null || true)"
    fi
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
