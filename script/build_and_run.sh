#!/usr/bin/env bash
set -euo pipefail

MODE="${1:-run}"
APP_NAME="NexusDesktop"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACKAGE_DIR="$ROOT_DIR/mac-app"
DIST_DIR="$PACKAGE_DIR/dist"
APP_BUNDLE="$DIST_DIR/Nexus.app"
APP_MACOS="$APP_BUNDLE/Contents/MacOS"
INSTALL_DIR="$HOME/Applications"
INSTALLED_APP="$INSTALL_DIR/Nexus.app"

pkill -x "$APP_NAME" >/dev/null 2>&1 || true

swift build --package-path "$PACKAGE_DIR"
BUILD_BINARY="$(swift build --package-path "$PACKAGE_DIR" --show-bin-path)/$APP_NAME"

rm -rf "$APP_BUNDLE"
mkdir -p "$APP_MACOS"
mkdir -p "$APP_BUNDLE/Contents/Resources"
cp "$BUILD_BINARY" "$APP_MACOS/$APP_NAME"
cp "$PACKAGE_DIR/Info.plist" "$APP_BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :NexusRepositoryPath string $ROOT_DIR" "$APP_BUNDLE/Contents/Info.plist" >/dev/null
cp "$PACKAGE_DIR/Resources/NexusIcon.icns" "$APP_BUNDLE/Contents/Resources/NexusIcon.icns"
chmod +x "$APP_MACOS/$APP_NAME"
codesign --force --deep --sign - --identifier com.nexus.desktop "$APP_BUNDLE"
codesign --verify --deep --strict "$APP_BUNDLE"
mkdir -p "$INSTALL_DIR"
rm -rf "$INSTALLED_APP"
ditto "$APP_BUNDLE" "$INSTALLED_APP"
codesign --verify --deep --strict "$INSTALLED_APP"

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
    /usr/bin/open -n "$INSTALLED_APP"
    for _ in $(seq 1 20); do
      pgrep -x "$APP_NAME" >/dev/null && curl -fsS http://127.0.0.1:3210/api/health >/dev/null 2>&1 && exit 0
      sleep 1
    done
    echo "Nexus app or local runtime did not become ready" >&2
    exit 1
    ;;
  *)
    echo "usage: $0 [run|--debug|--logs|--telemetry|--verify]" >&2
    exit 2
    ;;
esac
