#!/usr/bin/env bash
set -euo pipefail

MODE="${1:-run}"
APP_NAME="NexusDesktop"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACKAGE_DIR="$ROOT_DIR/mac-app"
DIST_DIR="$PACKAGE_DIR/dist"
VERIFY_MODE=false
case "$MODE" in
  --verify|verify) VERIFY_MODE=true ;;
esac

if [ "$VERIFY_MODE" = "true" ]; then
  APP_BUNDLE="$DIST_DIR/Nexus-Verify.app"
  VERIFY_STATE="$(mktemp -d "${TMPDIR:-/tmp}/nexus-desktop-verify.XXXXXX")"
  VERIFY_PORT="${NEXUS_VERIFY_PORT:-43210}"
  while lsof -nP -iTCP:"$VERIFY_PORT" -sTCP:LISTEN >/dev/null 2>&1; do
    VERIFY_PORT=$((VERIFY_PORT + 1))
  done
  VERIFY_SUFFIX="$$"
  VERIFY_LAUNCH_LABEL="com.nexus.desktop.verify.${VERIFY_SUFFIX}"
  VERIFY_CRON_LABEL="com.nexus.agent-cron.verify.${VERIFY_SUFFIX}"
  VERIFY_KEYCHAIN_SERVICE="com.nexus.desktop.verify.${VERIFY_SUFFIX}.secret"
  VERIFY_SUCCEEDED=false
  VERIFY_CLEANED=false
else
  APP_BUNDLE="$DIST_DIR/Nexus.app"
fi
APP_MACOS="$APP_BUNDLE/Contents/MacOS"
INSTALL_DIR="$HOME/Applications"
INSTALLED_APP="$INSTALL_DIR/Nexus.app"

cleanup_verify() {
  [ "$VERIFY_MODE" = "true" ] || return 0
  [ "$VERIFY_CLEANED" = "false" ] || return 0
  VERIFY_CLEANED=true
  launchctl bootout "gui/$(id -u)" \
    "$HOME/Library/LaunchAgents/${VERIFY_LAUNCH_LABEL}.plist" >/dev/null 2>&1 || true
  launchctl bootout "gui/$(id -u)" \
    "$HOME/Library/LaunchAgents/${VERIFY_CRON_LABEL}.plist" >/dev/null 2>&1 || true
  rm -f \
    "$HOME/Library/LaunchAgents/${VERIFY_LAUNCH_LABEL}.plist" \
    "$HOME/Library/LaunchAgents/${VERIFY_CRON_LABEL}.plist"
  for secret_name in WORKER_SECRET APP_ENCRYPTION_KEY NEXUS_DESKTOP_BOOTSTRAP_TOKEN NEXUS_SESSION_SECRET; do
    /usr/bin/security delete-generic-password \
      -s "$VERIFY_KEYCHAIN_SERVICE" -a "$secret_name" >/dev/null 2>&1 || true
  done
  pkill -f "$APP_BUNDLE/Contents/MacOS/$APP_NAME" >/dev/null 2>&1 || true
  if [ "$VERIFY_SUCCEEDED" = "true" ]; then
    rm -rf "$VERIFY_STATE" "$APP_BUNDLE"
  else
    echo "Isolated verification state retained at $VERIFY_STATE" >&2
  fi
}

if [ "$VERIFY_MODE" = "true" ]; then
  trap cleanup_verify EXIT
  trap 'exit 130' INT TERM HUP
else
  pkill -x "$APP_NAME" >/dev/null 2>&1 || true
fi

swift build --package-path "$PACKAGE_DIR"
BUILD_BINARY="$(swift build --package-path "$PACKAGE_DIR" --show-bin-path)/$APP_NAME"

rm -rf "$APP_BUNDLE"
mkdir -p "$APP_MACOS"
mkdir -p "$APP_BUNDLE/Contents/Resources"
cp "$BUILD_BINARY" "$APP_MACOS/$APP_NAME"
cp "$PACKAGE_DIR/Info.plist" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :NexusRepositoryPath string $ROOT_DIR" "$APP_BUNDLE/Contents/Info.plist" >/dev/null
if [ "$VERIFY_MODE" = "true" ]; then
  /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.nexus.desktop.verify.${VERIFY_SUFFIX}" \
    "$APP_BUNDLE/Contents/Info.plist" >/dev/null
  /usr/libexec/PlistBuddy -c "Add :NexusStateDirectory string $VERIFY_STATE" "$APP_BUNDLE/Contents/Info.plist" >/dev/null
  /usr/libexec/PlistBuddy -c "Add :NexusLocalPort integer $VERIFY_PORT" "$APP_BUNDLE/Contents/Info.plist" >/dev/null
  /usr/libexec/PlistBuddy -c "Add :NexusLaunchLabel string $VERIFY_LAUNCH_LABEL" "$APP_BUNDLE/Contents/Info.plist" >/dev/null
  /usr/libexec/PlistBuddy -c "Add :NexusAgentCronLabel string $VERIFY_CRON_LABEL" "$APP_BUNDLE/Contents/Info.plist" >/dev/null
  /usr/libexec/PlistBuddy -c "Add :NexusKeychainService string $VERIFY_KEYCHAIN_SERVICE" "$APP_BUNDLE/Contents/Info.plist" >/dev/null
  /usr/libexec/PlistBuddy -c "Add :NexusVerificationBootstrapFileDescriptor integer 3" "$APP_BUNDLE/Contents/Info.plist" >/dev/null
fi
cp "$PACKAGE_DIR/Resources/NexusIcon.icns" "$APP_BUNDLE/Contents/Resources/NexusIcon.icns"
chmod +x "$APP_MACOS/$APP_NAME"
if [ "$VERIFY_MODE" = "true" ]; then
  codesign --force --deep --sign - --identifier "com.nexus.desktop.verify.${VERIFY_SUFFIX}" "$APP_BUNDLE"
else
  codesign --force --deep --sign - --identifier com.nexus.desktop "$APP_BUNDLE"
fi
codesign --verify --deep --strict "$APP_BUNDLE"
if [ "$VERIFY_MODE" != "true" ]; then
  mkdir -p "$INSTALL_DIR"
  rm -rf "$INSTALLED_APP"
  ditto "$APP_BUNDLE" "$INSTALLED_APP"
  codesign --verify --deep --strict "$INSTALLED_APP"
fi

case "$MODE" in
  run)
    /usr/bin/open -n "$INSTALLED_APP"
    ;;
  --debug|debug)
    lldb -- "$INSTALLED_APP/Contents/MacOS/$APP_NAME"
    ;;
  --logs|logs)
    /usr/bin/open -n "$INSTALLED_APP"
    /usr/bin/log stream --info --style compact --predicate 'process == "NexusDesktop"'
    ;;
  --telemetry|telemetry)
    /usr/bin/open -n "$INSTALLED_APP"
    /usr/bin/log stream --info --style compact --predicate 'subsystem == "com.nexus.desktop"'
    ;;
  --verify|verify)
    # Use disposable, isolated Keychain capabilities. `-A` is acceptable only
    # for these random test values because the items are deleted on every exit;
    # production secrets retain their normal application ACL.
    for secret_name in WORKER_SECRET APP_ENCRYPTION_KEY NEXUS_DESKTOP_BOOTSTRAP_TOKEN NEXUS_SESSION_SECRET; do
      secret_value="$(/usr/bin/openssl rand -hex 32)"
      /usr/bin/security add-generic-password \
        -U -s "$VERIFY_KEYCHAIN_SERVICE" -a "$secret_name" -w "$secret_value" -A >/dev/null
    done
    unset secret_name secret_value
    VERIFY_WORKER_SECRET="$(/usr/bin/security find-generic-password \
      -s "$VERIFY_KEYCHAIN_SERVICE" -a WORKER_SECRET -w 2>/dev/null || true)"
    if [ -z "$VERIFY_WORKER_SECRET" ]; then
      echo "Nexus worker capability is missing from Keychain" >&2
      exit 1
    fi
    VERIFY_BOOTSTRAP_SECRET="$(/usr/bin/security find-generic-password \
      -s "$VERIFY_KEYCHAIN_SERVICE" -a NEXUS_DESKTOP_BOOTSTRAP_TOKEN -w 2>/dev/null || true)"
    if [ -z "$VERIFY_BOOTSTRAP_SECRET" ]; then
      echo "Nexus native bootstrap capability is missing from verification Keychain" >&2
      exit 1
    fi
    # Launch directly to avoid persisted SwiftUI restoration. File descriptor 3
    # carries one disposable capability through a pipe, never argv/env/disk.
    "$APP_MACOS/$APP_NAME" 3<<<"$VERIFY_BOOTSTRAP_SECRET" >/dev/null 2>&1 &
    unset VERIFY_BOOTSTRAP_SECRET
    for _ in $(seq 1 240); do
      if pgrep -f "$APP_BUNDLE/Contents/MacOS/$APP_NAME" >/dev/null \
        && curl --connect-timeout 1 --max-time 2 -fsS \
          "http://127.0.0.1:${VERIFY_PORT}/api/health" >/dev/null 2>&1 \
        && curl --connect-timeout 1 --max-time 2 -fsS \
          -H "Authorization: Bearer $VERIFY_WORKER_SECRET" \
          "http://127.0.0.1:${VERIFY_PORT}/api/readiness" >/dev/null 2>&1 \
        && grep -Eq 'finished nexus://app/applications .*status 200' "$VERIFY_STATE/scheme-handler.log" 2>/dev/null \
        && grep -Eq 'finished nexus://app/api/session .*status 200' "$VERIFY_STATE/scheme-handler.log" 2>/dev/null \
        && grep -Eq 'finished nexus://app/api/local/system .*status 200' "$VERIFY_STATE/scheme-handler.log" 2>/dev/null; then
        VERIFY_SUCCEEDED=true
        echo "Nexus isolated desktop verification passed on port $VERIFY_PORT."
        exit 0
      fi
      sleep 1
    done
    echo "Nexus app, embedded UI, or isolated local runtime did not become ready" >&2
    exit 1
    ;;
  *)
    echo "usage: $0 [run|--debug|--logs|--telemetry|--verify]" >&2
    exit 2
    ;;
esac
