#!/bin/bash
set -euo pipefail
set +x

MODE="${1:---release}"
case "$MODE" in
  --release) DISTRIBUTION=true ;;
  --assemble-only) DISTRIBUTION=false ;;
  *)
    echo "usage: $0 [--release|--assemble-only]" >&2
    exit 64
    ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACKAGE_DIR="$ROOT/mac-app"
DIST_DIR="${NEXUS_RELEASE_DIST_DIR:-$PACKAGE_DIR/dist/release}"
APP="$DIST_DIR/Nexus.app"
ZIP="$DIST_DIR/Nexus.zip"
RUNTIME_REL="Contents/Resources/runtime"

# shellcheck disable=SC1091
. "$PACKAGE_DIR/runtime-versions.env"

fail() {
  echo "release packaging failed: $*" >&2
  exit 1
}

require_tool() {
  command -v "$1" >/dev/null 2>&1 || fail "required tool is missing: $1"
}

for tool in git npm node swift ditto rsync codesign shasum file rg lipo otool install_name_tool; do
  require_tool "$tool"
done

[ "$(uname -m)" = "$NEXUS_RUNTIME_ARCH" ] \
  || fail "this release profile requires $NEXUS_RUNTIME_ARCH"

NODE_SOURCE="${NEXUS_NODE_SOURCE:-$(command -v node)}"
if [ -x "$ROOT/bin/uv" ]; then
  DEFAULT_UV_SOURCE="$ROOT/bin/uv"
else
  DEFAULT_UV_SOURCE="$(command -v uv || true)"
fi
UV_SOURCE="${NEXUS_UV_SOURCE:-$DEFAULT_UV_SOURCE}"
[ -x "$UV_SOURCE" ] || fail "pinned uv runtime is missing"
PYTHON_EXECUTABLE="${NEXUS_PYTHON_SOURCE:-$("$UV_SOURCE" python find "$NEXUS_PYTHON_VERSION")}"
PYTHON_ROOT="$(cd "$(dirname "$PYTHON_EXECUTABLE")/.." && pwd)"

[ "$("$NODE_SOURCE" --version)" = "$NEXUS_NODE_VERSION" ] \
  || fail "Node version mismatch"
[ "$("$UV_SOURCE" --version | awk '{print $2}')" = "$NEXUS_UV_VERSION" ] \
  || fail "uv version mismatch"
[ "$("$PYTHON_EXECUTABLE" -c 'import platform; print(platform.python_version())')" = "$NEXUS_PYTHON_VERSION" ] \
  || fail "Python version mismatch"
[ "$(node -p "require('$ROOT/worker/node_modules/playwright/package.json').version")" = "$NEXUS_PLAYWRIGHT_VERSION" ] \
  || fail "Playwright version mismatch"
[ "$(node -p "require('$ROOT/node_modules/playwright/package.json').version")" = "$NEXUS_PLAYWRIGHT_VERSION" ] \
  || fail "Next/runtime Playwright version mismatch"
[ "$(node -p "require('$ROOT/worker/node_modules/playwright-core/browsers.json').browsers.find((b) => b.name === 'chromium').revision")" = "$NEXUS_CHROMIUM_REVISION" ] \
  || fail "Chromium revision mismatch"

if [ "$DISTRIBUTION" = "true" ]; then
  [ -n "${DEVELOPER_ID_APPLICATION:-}" ] \
    || fail "DEVELOPER_ID_APPLICATION is required"
  [ -n "${NEXUS_NOTARY_KEYCHAIN_PROFILE:-}" ] \
    || fail "NEXUS_NOTARY_KEYCHAIN_PROFILE is required"
  git -C "$ROOT" diff --quiet --ignore-submodules -- \
    || fail "release worktree must be clean"
  git -C "$ROOT" diff --cached --quiet --ignore-submodules -- \
    || fail "release index must be clean"
  [ -z "$(git -C "$ROOT" status --porcelain=v1 --untracked-files=all)" ] \
    || fail "release worktree contains untracked source"
  git -C "$ROOT" verify-commit HEAD >/dev/null 2>&1 \
    || fail "HEAD must be a cryptographically signed commit"
fi

"$ROOT/scripts/verify-source-hygiene.sh"

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/nexus-release-stage.XXXXXX")"
BUILD_STATE="$(mktemp -d "${TMPDIR:-/tmp}/nexus-release-build-state.XXXXXX")"
VERIFY_VENV="$(mktemp -d "${TMPDIR:-/tmp}/nexus-release-verify.XXXXXX")"
SOURCE="$STAGE/source"
cleanup() {
  /bin/rm -rf "$STAGE" "$BUILD_STATE" "$VERIFY_VENV"
}
trap cleanup EXIT INT TERM HUP

# Build from an immutable snapshot that cannot see ignored developer env files,
# browser profiles, local databases or an earlier package artifact.
mkdir -p "$SOURCE"
rsync -a --delete \
  --exclude '.git/' \
  --exclude '.env*' \
  --exclude '.next/' \
  --exclude '.next-local/' \
  --exclude '.nexus-data/' \
  --exclude '.nexus-local/' \
  --exclude '.nexus-recovery/' \
  --exclude '.build/' \
  --exclude '__pycache__/' \
  --exclude 'node_modules/' \
  --exclude 'mac-app/dist/' \
  --exclude 'worker/nexus-profile/' \
  --exclude 'uploads/' \
  --exclude 'playwright-browsers/' \
  --exclude 'skyvern-wheelhouse/' \
  --exclude '*.test.ts' \
  --exclude '*.test.mjs' \
  --exclude '*.test.js' \
  --exclude '**/*.test.ts' \
  --exclude '**/*.test.mjs' \
  --exclude '**/*.test.js' \
  --exclude '.DS_Store' \
  "$ROOT/" "$SOURCE/"
SOURCE_HASH="$(
  find "$SOURCE" -type f -print \
    | LC_ALL=C sort \
    | while IFS= read -r source_file; do
        relative_path="${source_file#"$SOURCE"/}"
        printf '%s:' "$relative_path"
        shasum -a 256 "$source_file" | awk '{print $1}'
      done \
    | shasum -a 256 \
    | awk '{print $1}'
)"
/bin/cp -cR "$ROOT/node_modules" "$SOURCE/node_modules"
/bin/cp -cR "$ROOT/worker/node_modules" "$SOURCE/worker/node_modules"
if find "$SOURCE" -type f -name '.env*' -print -quit | grep -q .; then
  fail "sanitized build snapshot contains an environment file"
fi

(
  cd "$SOURCE"
  NEXUS_STATE_DIR="$BUILD_STATE/state" \
  USER_DATA_DIR="$BUILD_STATE/browser-profile" \
  DATABASE_URL="file:$BUILD_STATE/build.db" \
  APP_URL="http://127.0.0.1:3210" \
  NEXUS_LOCAL_MODE=true \
  NEXT_PUBLIC_NEXUS_LOCAL_MODE=true \
  NEXUS_LOCAL_USER_EMAIL="release-build@nexus.invalid" \
  NEXUS_LOCAL_USER_NAME="Nexus Release Build" \
  WORKER_SECRET="NEXUS_RELEASE_BUILD_ONLY" \
  APP_ENCRYPTION_KEY="NEXUS_RELEASE_BUILD_ONLY" \
  NEXUS_DESKTOP_BOOTSTRAP_TOKEN="NEXUS_RELEASE_BUILD_ONLY" \
  NEXUS_SESSION_SECRET="NEXUS_RELEASE_BUILD_ONLY" \
  npm run build
)

[ -f "$SOURCE/.next-local/standalone/server.js" ] \
  || fail "standalone Next.js server is missing"
if find "$SOURCE/.next-local/standalone" \
  \( -path '*/worker/nexus-profile/*' -o -path '*/.nexus-data/*' -o -name 'Cookies' -o -name 'Login Data' \) \
  -print -quit | grep -q .; then
  fail "Next.js output traced local browser/runtime data"
fi
# Search the generated server bundle for build-only markers. Shell scripts that
# are part of the packaging tooling (not runtime code) are excluded; a stray
# marker in an executable/server file is still a packaging failure.
if rg -Il -g '!*.sh' 'NEXUS_RELEASE_BUILD_ONLY|release-build@nexus\.invalid' "$SOURCE/.next-local/standalone" | grep -q .; then
  fail "build-only identity or channel marker was embedded in the server bundle"
fi

swift build --package-path "$SOURCE/mac-app" -c release
SWIFT_BINARY="$(swift build --package-path "$SOURCE/mac-app" -c release --show-bin-path)/NexusDesktop"

APP_STAGE="$STAGE/Nexus.app"
RUNTIME="$APP_STAGE/$RUNTIME_REL"
mkdir -p "$APP_STAGE/Contents/MacOS" "$APP_STAGE/Contents/Resources" "$RUNTIME/bin"
cp "$SWIFT_BINARY" "$APP_STAGE/Contents/MacOS/NexusDesktop"
cp "$SOURCE/mac-app/Info.plist" "$APP_STAGE/Contents/Info.plist"
cp "$SOURCE/mac-app/Resources/NexusIcon.icns" "$APP_STAGE/Contents/Resources/NexusIcon.icns"
chmod 755 "$APP_STAGE/Contents/MacOS/NexusDesktop"

PACKAGE_VERSION="$(node -p "require('$SOURCE/package.json').version")"
BUILD_NUMBER="${NEXUS_BUILD_NUMBER:-$(git -C "$ROOT" rev-list --count HEAD)}"
/usr/libexec/PlistBuddy -c "Add :CFBundleShortVersionString string $PACKAGE_VERSION" "$APP_STAGE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleVersion string $BUILD_NUMBER" "$APP_STAGE/Contents/Info.plist"

mkdir -p "$RUNTIME/.next-local"
ditto "$SOURCE/.next-local/standalone" "$RUNTIME/.next-local/standalone"
mkdir -p "$RUNTIME/.next-local/standalone/.next-local"
ditto "$SOURCE/.next-local/static" "$RUNTIME/.next-local/standalone/.next-local/static"
[ ! -d "$SOURCE/public" ] || ditto "$SOURCE/public" "$RUNTIME/.next-local/standalone/public"

# Next's file tracer follows Playwright's JavaScript imports but does not retain
# the package-level browser registry loaded dynamically by coreBundle.js. The
# server imports Playwright for readiness diagnostics, so a missing registry can
# make even the control plane fail at startup in the signed app.
mkdir -p "$RUNTIME/.next-local/standalone/node_modules/playwright-core"
cp "$SOURCE/node_modules/playwright-core/browsers.json" \
  "$RUNTIME/.next-local/standalone/node_modules/playwright-core/browsers.json"
[ -s "$RUNTIME/.next-local/standalone/node_modules/playwright-core/browsers.json" ] \
  || fail "standalone Playwright browser registry is missing"

# Next records its tracing root in generated server metadata. The field is not
# used by a production standalone server, but retaining the developer's
# absolute source path would make the artifact machine-specific.
"$NODE_SOURCE" - "$RUNTIME/.next-local/standalone/server.js" "$SOURCE" "$ROOT" <<'NODE'
const fs = require('node:fs');
const [, , filename, ...sourceRoots] = process.argv;
let source = fs.readFileSync(filename, 'utf8');
for (const sourceRoot of sourceRoots) source = source.replaceAll(sourceRoot, '/NexusBuildRoot');
fs.writeFileSync(filename, source);
NODE

mkdir -p "$RUNTIME/prisma" "$RUNTIME/worker" "$RUNTIME/mac-app"
ditto "$SOURCE/prisma/sqlite-migrations" "$RUNTIME/prisma/sqlite-migrations"
cp "$SOURCE/package.json" "$SOURCE/package-lock.json" "$RUNTIME/"
cp "$SOURCE/worker/package.json" "$SOURCE/worker/package-lock.json" "$SOURCE/worker/tsconfig.json" "$RUNTIME/worker/"
rsync -a --delete \
  --exclude '*.test.ts' \
  --exclude 'integration.test.ts' \
  --exclude 'auth-smoke.ts' \
  "$SOURCE/worker/src/" "$RUNTIME/worker/src/"
rsync -a --delete \
  --exclude '.cache' \
  --exclude '.DS_Store' \
  "$SOURCE/worker/node_modules/" "$RUNTIME/worker/node_modules/"

# The worker imports shared engine-capability logic from the repo lib/ tree.
# Ship the minimal surface the worker runtime needs; full lib/ is not required.
mkdir -p "$RUNTIME/lib"
cp "$SOURCE/lib/engine-capability.ts" "$RUNTIME/lib/engine-capability.ts"
# Drop prebuilt binaries for the wrong architecture; the runtime is arm64-only.
find "$RUNTIME" -type d -name 'darwin-x64' -print0 | xargs -0 /bin/rm -rf

runtime_scripts=(
  apply-local-migrations.sh apply-sqlite-migrations.mjs backup-local-data.sh
  com.nexus.agent-cron.plist com.nexus.desktop.local.plist
  import-recovery-export.mjs load-keychain-secrets.sh load-release-identity.sh
  migrate-secrets-to-keychain.sh nexus-agent-cron.sh nexus-desktop-service.sh
  restore-local-data.sh resume-nexus.sh run-local-stack.sh runtime-tree-hash.mjs runtime-versions.env setup-local-skyvern.sh
  skyvern-nexus-server.py skyvern-requirements.in skyvern-requirements.lock
  skyvern-sqlite-bootstrap.py
  stop-local-stack.sh upgrade-local-runtime.sh
)
for runtime_script in "${runtime_scripts[@]}"; do
  cp "$SOURCE/mac-app/$runtime_script" "$RUNTIME/mac-app/$runtime_script"
done
chmod 755 "$RUNTIME/mac-app/"*.sh "$RUNTIME/mac-app/"*.py

"$SOURCE/worker/node_modules/.bin/esbuild" "$SOURCE/mac-app/telegram-poller.ts" \
  --bundle --platform=node --format=esm --target=node22 \
  --outfile="$RUNTIME/bin/telegram-poller.mjs"
"$SOURCE/worker/node_modules/.bin/esbuild" "$SOURCE/mac-app/sync-local-integrations.ts" \
  --bundle --platform=node --format=esm --target=node22 \
  --outfile="$RUNTIME/bin/sync-local-integrations.mjs"

lipo "$NODE_SOURCE" -thin "$NEXUS_RUNTIME_ARCH" -output "$RUNTIME/bin/node"
cp "$UV_SOURCE" "$RUNTIME/bin/uv"
ditto "$PYTHON_ROOT" "$RUNTIME/python"
chmod 755 "$RUNTIME/bin/node" "$RUNTIME/bin/uv"

# Homebrew's Python extension modules link to Homebrew-managed SQLite, XZ,
# mpdecimal and OpenSSL dylibs. Ship the exact hash-pinned libraries beside
# the extension modules and rewrite every Homebrew load command to
# @loader_path so the interpreter remains usable on a Mac without Homebrew.
PYTHON_DYNLOAD_DIR="$RUNTIME/python/Frameworks/Python.framework/Versions/3.11/lib/python3.11/lib-dynload"
python_dylibs=(
  "libcrypto.3.dylib:$NEXUS_PYTHON_LIBCRYPTO_SHA256"
  "liblzma.5.dylib:$NEXUS_PYTHON_LIBLZMA_SHA256"
  "libmpdec.4.dylib:$NEXUS_PYTHON_LIBMPDEC_SHA256"
  "libsqlite3.dylib:$NEXUS_PYTHON_LIBSQLITE_SHA256"
  "libssl.3.dylib:$NEXUS_PYTHON_LIBSSL_SHA256"
)
for dylib_record in "${python_dylibs[@]}"; do
  dylib_name="${dylib_record%%:*}"
  expected_hash="${dylib_record#*:}"
  dylib_source="$SOURCE/bin/python-libs/$dylib_name"
  [ -f "$dylib_source" ] || fail "pinned Python dylib is missing: $dylib_name"
  [ "$(shasum -a 256 "$dylib_source" | awk '{print $1}')" = "$expected_hash" ] \
    || fail "pinned Python dylib hash mismatch: $dylib_name"
  cp "$dylib_source" "$PYTHON_DYNLOAD_DIR/$dylib_name"
  chmod 755 "$PYTHON_DYNLOAD_DIR/$dylib_name"
done

while IFS= read -r python_macho; do
  while IFS= read -r absolute_load; do
    [ -n "$absolute_load" ] || continue
    dependency_name="$(basename "$absolute_load")"
    [ -f "$PYTHON_DYNLOAD_DIR/$dependency_name" ] \
      || fail "unpackaged Homebrew Python dependency: $absolute_load"
    install_name_tool -change "$absolute_load" \
      "@loader_path/$dependency_name" "$python_macho"
  done < <(
    otool -m -L "$python_macho" \
      | awk '$1 ~ /^\/opt\/homebrew\// { print $1 }'
  )
done < <(
  find "$PYTHON_DYNLOAD_DIR" -maxdepth 1 -type f -print \
    | while IFS= read -r candidate; do
        file "$candidate" | grep -q 'Mach-O' && printf '%s\n' "$candidate"
      done
)
for dylib_record in "${python_dylibs[@]}"; do
  dylib_name="${dylib_record%%:*}"
  install_name_tool -id "@rpath/$dylib_name" "$PYTHON_DYNLOAD_DIR/$dylib_name"
done

# Homebrew's framework executables carry an absolute LC_LOAD_DYLIB pointing
# back into the build machine's Cellar. Rewrite both launchers to the framework
# copied into the app before signing, otherwise codesign can pass while Python
# still fails at runtime on another Mac.
PYTHON_FRAMEWORK="$RUNTIME/python/Frameworks/Python.framework/Versions/3.11"
PYTHON_FRAMEWORK_BINARY="$PYTHON_FRAMEWORK/Python"
PYTHON_CLI="$PYTHON_FRAMEWORK/bin/python3.11"
PYTHON_APP_CLI="$PYTHON_FRAMEWORK/Resources/Python.app/Contents/MacOS/Python"
for python_binary in "$PYTHON_FRAMEWORK_BINARY" "$PYTHON_CLI" "$PYTHON_APP_CLI"; do
  [ -f "$python_binary" ] || fail "embedded Python binary is missing: $python_binary"
done
PYTHON_ABSOLUTE_LOAD="$(
  otool -m -L "$PYTHON_CLI" \
    | awk '$1 ~ /\/Python\.framework\/Versions\/3\.11\/Python$/ { print $1; exit }'
)"
[ -n "$PYTHON_ABSOLUTE_LOAD" ] \
  || fail "could not identify the embedded Python framework load command"
install_name_tool -id '@rpath/Python' "$PYTHON_FRAMEWORK_BINARY"
install_name_tool -change "$PYTHON_ABSOLUTE_LOAD" '@executable_path/../Python' "$PYTHON_CLI"
install_name_tool -change "$PYTHON_ABSOLUTE_LOAD" '@executable_path/../../../../Python' "$PYTHON_APP_CLI"

# Homebrew's installation receipt contains the build machine's absolute cache
# path and is not required by the embedded interpreter. Keep local paths out of
# the release artifact so a clean checkout produces machine-independent output.
rm -f "$RUNTIME/python/INSTALL_RECEIPT.json"

# Homebrew Python embeds a relative symlink to the global site-packages tree.
# In a packaged runtime the target is outside the bundle and breaks codesign/verify.
# Skyvern runs in an isolated venv, so an empty site-packages directory is sufficient.
PYTHON_SITE_PACKAGES=("$RUNTIME/python/Frameworks/Python.framework/Versions/3.11/lib/python3.11/site-packages")
for sp in "${PYTHON_SITE_PACKAGES[@]}"; do
  if [ -L "$sp" ]; then
    rm -f "$sp"
    mkdir -p "$sp"
    chmod 755 "$sp"
  fi
done

WHEELHOUSE_SOURCE="${NEXUS_SKYVERN_WHEELHOUSE_SOURCE:-}"
mkdir -p "$RUNTIME/mac-app/skyvern-wheelhouse"
if [ -n "$WHEELHOUSE_SOURCE" ]; then
  [ -d "$WHEELHOUSE_SOURCE" ] || fail "configured Skyvern wheelhouse does not exist"
  rsync -a --delete "$WHEELHOUSE_SOURCE/" "$RUNTIME/mac-app/skyvern-wheelhouse/"
else
  "$UV_SOURCE" venv --seed --python "$PYTHON_EXECUTABLE" "$VERIFY_VENV/download"
  "$VERIFY_VENV/download/bin/python" -m pip download \
    --require-hashes --only-binary=:all: \
    --dest "$RUNTIME/mac-app/skyvern-wheelhouse" \
    -r "$SOURCE/mac-app/skyvern-requirements.lock"
fi

# Distribution builds verify the wheelhouse by installing into a throwaway venv.
# Assemble-only builds keep the wheelhouse and rely on the manifest/verifier.
if [ "$DISTRIBUTION" = "true" ]; then
  "$UV_SOURCE" venv --seed --python "$PYTHON_EXECUTABLE" "$VERIFY_VENV/install"
  "$VERIFY_VENV/install/bin/python" -m pip install \
    --no-index \
    --find-links "$RUNTIME/mac-app/skyvern-wheelhouse" \
    --require-hashes \
    --no-deps \
    -r "$SOURCE/mac-app/skyvern-requirements.lock"
fi

# Assemble-only builds may reuse a pinned, already-verified local browser cache
# from the repo to avoid a fresh Playwright install/upgrade step.  The cache is
# still integrity-checked against the runtime manifest below.  The packaged
# browser bundle is a third-party signed artifact; it must not be ad-hoc
# re-signed (see sign_nested_code).
BROWSER_SOURCE="${NEXUS_PLAYWRIGHT_BROWSERS_SOURCE:-}"
if [ "$DISTRIBUTION" = "false" ] && [ -z "$BROWSER_SOURCE" ]; then
  local_browsers="$ROOT/playwright-browsers"
  if [ -d "$local_browsers/chromium-$NEXUS_CHROMIUM_REVISION/chrome-mac-arm64" ] \
    && [ -d "$local_browsers/chromium_headless_shell-$NEXUS_CHROMIUM_REVISION/chrome-headless-shell-mac-arm64" ]; then
    BROWSER_SOURCE="$local_browsers"
  fi
fi
if [ -n "$BROWSER_SOURCE" ]; then
  [ -d "$BROWSER_SOURCE" ] || fail "configured Playwright browser directory does not exist"
  mkdir -p "$RUNTIME/playwright-browsers"
  rsync -a --delete "$BROWSER_SOURCE/" "$RUNTIME/playwright-browsers/"
else
  PLAYWRIGHT_BROWSERS_PATH="$RUNTIME/playwright-browsers" \
    "$RUNTIME/bin/node" "$RUNTIME/worker/node_modules/playwright/cli.js" install chromium
fi
BROWSER_EXECUTABLE="$(
  PLAYWRIGHT_BROWSERS_PATH="$RUNTIME/playwright-browsers" \
    "$RUNTIME/bin/node" -e "process.stdout.write(require('$RUNTIME/worker/node_modules/playwright').chromium.executablePath())"
)"
[ -x "$BROWSER_EXECUTABLE" ] || fail "pinned Playwright Chromium was not packaged"
HEADLESS_SHELL_EXECUTABLE="$(find "$RUNTIME/playwright-browsers" -path "*/chromium_headless_shell-$NEXUS_CHROMIUM_REVISION/chrome-headless-shell-mac-arm64/chrome-headless-shell" -print -quit)"
FFMPEG_EXECUTABLE="$(find "$RUNTIME/playwright-browsers" -path "*/ffmpeg-*/ffmpeg-mac" -print -quit)"
[ -x "$HEADLESS_SHELL_EXECUTABLE" ] || fail "pinned Playwright headless shell was not packaged"
[ -x "$FFMPEG_EXECUTABLE" ] || fail "pinned Playwright ffmpeg was not packaged"

if [ "$DISTRIBUTION" = "true" ]; then
  BUILD_SHA="$(git -C "$ROOT" rev-parse HEAD)"
else
  BUILD_SHA="assemble-$SOURCE_HASH"
fi
# Build identity and manifest hashes are derived after the bundle is copied
# and signed so the recorded SHA-256 values match the signed binaries.

for forbidden in '.env.local' 'runtime.env' 'nexus-v3.db' 'Cookies' 'Login Data' 'INSTALL_RECEIPT.json'; do
  if find "$RUNTIME" -name "$forbidden" -print -quit | grep -q .; then
    fail "forbidden local state in bundle: $forbidden"
  fi
done
if find "$RUNTIME" \( -path '*/.nexus-data/*' -o -path '*/nexus-profile/*' \) -print -quit | grep -q .; then
  fail "local runtime or browser profile entered the app bundle"
fi
if rg -aFl "$ROOT" "$RUNTIME" | grep -q .; then
  fail "absolute source repository path entered the app bundle"
fi
if rg -aFl "$SOURCE" "$RUNTIME" | grep -q .; then
  fail "absolute sanitized build path entered the app bundle"
fi
secret_hits="$(
  {
    rg -Il 'sk-or-v1-[A-Za-z0-9_-]{20,}|NEXUS_RELEASE_BUILD_ONLY' "$RUNTIME" || true
    rg -IlU '(?m)^-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=]{40,}\r?\n' "$RUNTIME" || true
  } | LC_ALL=C sort -u | grep -v '/test/certdata/' || true
)"
if [ -n "$secret_hits" ]; then
  printf '%s\n' "$secret_hits" >&2
  fail "secret sentinel or private key material entered the app bundle"
fi

mkdir -p "$DIST_DIR"
/bin/rm -rf "$APP" "$ZIP"
ditto "$APP_STAGE" "$APP"

FINAL_RUNTIME="$APP/$RUNTIME_REL"

DEPENDENCY_HASH="$(
  {
    shasum -a 256 "$FINAL_RUNTIME/package-lock.json"
    shasum -a 256 "$FINAL_RUNTIME/worker/package-lock.json"
    shasum -a 256 "$FINAL_RUNTIME/mac-app/skyvern-requirements.lock"
    shasum -a 256 "$FINAL_RUNTIME/mac-app/runtime-versions.env"
  } | shasum -a 256 | awk '{print $1}'
)"

# Derive schema/config/release identity from the same source the runtime uses.
# shellcheck disable=SC1091
NEXUS_BUILD_SHA="$BUILD_SHA" NEXUS_DEPENDENCY_HASH="$DEPENDENCY_HASH" REPO="$SOURCE" . "$SOURCE/mac-app/load-release-identity.sh"

RUNTIME_ENTITLEMENTS="$SOURCE/mac-app/entitlements-runtime.plist"

if [ "$DISTRIBUTION" = "false" ]; then
  SIGN_IDENTITY="-"
else
  SIGN_IDENTITY="$DEVELOPER_ID_APPLICATION"
fi

# Sign executable code from the inside out before recording hashes. Signing
# mutates Mach-O files, so binary SHA-256s and the tree hash must be captured
# afterwards. Parent bundles are signed after their contents.
sign_nested_code() {
  local timestamp_flag="$1"
  while IFS= read -r executable; do
    codesign --force --options runtime $timestamp_flag \
      --entitlements "$RUNTIME_ENTITLEMENTS" \
      --sign "$SIGN_IDENTITY" "$executable"
  done < <(
    find "$APP/$RUNTIME_REL" -type f \
      -not -path '*/playwright-browsers/*' \
      -not -path '*/chromium-*/chrome-*/*' \
      \( -perm -111 -o -name '*.node' -o -name '*.dylib' -o -name '*.so' \) \
      -print | while IFS= read -r candidate; do
        # Most executable files under node_modules are scripts rather than
        # Mach-O binaries. Treat them as an ordinary non-match so `set -e`
        # cannot silently stop the signing input stream.
        if file "$candidate" | grep -q 'Mach-O'; then
          printf '%s\n' "$candidate"
        fi
      done | awk '{ print length, $0 }' | sort -rn | cut -d' ' -f2-
  )

  while IFS= read -r nested_app; do
    # Playwright/Chromium is a third-party signed bundle.  Re-signing it
    # reliably fails with "bundle format unrecognized" and is unnecessary for
    # a validation or a distribution artifact that relies on the runtime
    # manifest hash.  Skip any bundled browser app entirely.
    case "$nested_app" in
      *playwright-browsers*|*/chromium-*) continue ;;
    esac
    codesign --force --deep --options runtime $timestamp_flag \
      --entitlements "$RUNTIME_ENTITLEMENTS" \
      --sign "$SIGN_IDENTITY" "$nested_app"
  done < <(find "$APP/$RUNTIME_REL" -depth -type d -name '*.app' -print)

  # Ad-hoc signatures have no TeamIdentifier. Keep hardened runtime enabled,
  # but allow only the two embedded Python launchers to load the separately
  # ad-hoc-signed Python framework in assemble-only beta artifacts. A
  # Developer ID distribution has one team identity throughout and does not
  # receive this exception.
  if [ "$DISTRIBUTION" = "false" ]; then
    local node_beta_entitlements="$SOURCE/mac-app/entitlements-node-beta.plist"
    local python_beta_entitlements="$SOURCE/mac-app/entitlements-python-beta.plist"
    local python_framework="$APP/$RUNTIME_REL/python/Frameworks/Python.framework/Versions/3.11"
    codesign --force --options runtime \
      --entitlements "$node_beta_entitlements" \
      --sign "$SIGN_IDENTITY" "$APP/$RUNTIME_REL/bin/node"
    codesign --force --options runtime \
      --entitlements "$python_beta_entitlements" \
      --sign "$SIGN_IDENTITY" "$python_framework/bin/python3.11"
    codesign --force --options runtime \
      --entitlements "$python_beta_entitlements" \
      --sign "$SIGN_IDENTITY" "$python_framework/Resources/Python.app"
    # Python.framework's main binary seals the framework resources as part of
    # its own signature. Re-sign it after both launchers so their final
    # entitlements and signatures are included in that seal.
    codesign --force --options runtime \
      --entitlements "$RUNTIME_ENTITLEMENTS" \
      --sign "$SIGN_IDENTITY" "$python_framework/Python"
  fi
}

if [ "$DISTRIBUTION" = "false" ]; then
  sign_nested_code ""
else
  sign_nested_code "--timestamp"
fi

# Record signed binary hashes against the final runtime paths.
NODE_SHA="$(shasum -a 256 "$FINAL_RUNTIME/bin/node" | awk '{print $1}')"
UV_SHA="$(shasum -a 256 "$FINAL_RUNTIME/bin/uv" | awk '{print $1}')"
PYTHON_SHA="$(shasum -a 256 "$FINAL_RUNTIME/python/bin/python3.11" | awk '{print $1}')"

chromium_relative="$(python3 -c "import os,sys; print(os.path.relpath(os.path.realpath(sys.argv[1]), os.path.realpath(sys.argv[2])))" "$BROWSER_EXECUTABLE" "$RUNTIME")"
headless_relative="$(python3 -c "import os,sys; print(os.path.relpath(os.path.realpath(sys.argv[1]), os.path.realpath(sys.argv[2])))" "$HEADLESS_SHELL_EXECUTABLE" "$RUNTIME")"
ffmpeg_relative="$(python3 -c "import os,sys; print(os.path.relpath(os.path.realpath(sys.argv[1]), os.path.realpath(sys.argv[2])))" "$FFMPEG_EXECUTABLE" "$RUNTIME")"

CHROMIUM_EXECUTABLE="$FINAL_RUNTIME/$chromium_relative"
HEADLESS_EXECUTABLE="$FINAL_RUNTIME/$headless_relative"
FFMPEG_EXECUTABLE_FINAL="$FINAL_RUNTIME/$ffmpeg_relative"

CHROMIUM_SHA="$(shasum -a 256 "$CHROMIUM_EXECUTABLE" | awk '{print $1}')"
HEADLESS_SHA="$(shasum -a 256 "$HEADLESS_EXECUTABLE" | awk '{print $1}')"
FFMPEG_SHA="$(shasum -a 256 "$FFMPEG_EXECUTABLE_FINAL" | awk '{print $1}')"

printf 'NEXUS_PACKAGED_RUNTIME_V1\n' > "$FINAL_RUNTIME/.nexus-packaged-runtime"

cat > "$FINAL_RUNTIME/.nexus-release-build" <<EOF
NEXUS_RELEASE_ID=$NEXUS_RELEASE_ID
NEXUS_BUILD_SHA=$BUILD_SHA
NEXUS_SCHEMA_VERSION=$NEXUS_SCHEMA_VERSION
NEXUS_SCHEMA_HASH=$NEXUS_SCHEMA_HASH
NEXUS_CONFIG_HASH=$NEXUS_CONFIG_HASH
NEXUS_RUNTIME_POLICY_HASH=$NEXUS_RUNTIME_POLICY_HASH
NEXUS_DEPENDENCY_HASH=$DEPENDENCY_HASH
EOF

cat > "$FINAL_RUNTIME/runtime-manifest.json" <<EOF
{"formatVersion":2,"commitId":"$BUILD_SHA","dependencyHash":"$DEPENDENCY_HASH","architecture":"$NEXUS_RUNTIME_ARCH","node":{"version":"$NEXUS_NODE_VERSION","sha256":"$NODE_SHA"},"python":{"version":"$NEXUS_PYTHON_VERSION","sha256":"$PYTHON_SHA"},"uv":{"version":"$NEXUS_UV_VERSION","sha256":"$UV_SHA"},"playwright":{"version":"$NEXUS_PLAYWRIGHT_VERSION","chromiumRevision":"$NEXUS_CHROMIUM_REVISION","chromiumVersion":"$NEXUS_CHROMIUM_VERSION","chromiumExecutable":{"path":"$chromium_relative","sha256":"$CHROMIUM_SHA"},"headlessShell":{"path":"$headless_relative","sha256":"$HEADLESS_SHA"},"ffmpeg":{"path":"$ffmpeg_relative","sha256":"$FFMPEG_SHA"}}}
EOF

# Verify-style runtime tree hash (files + symlinks, sorted, with symlink
# targets). The helper streams file contents in one Node process rather than
# spawning a shell process for every package file.
RUNTIME_TREE_HASH="$(node "$SOURCE/mac-app/runtime-tree-hash.mjs" "$FINAL_RUNTIME")"

cat > "$APP/Contents/Resources/release-manifest.json" <<EOF
{"formatVersion":1,"commitId":"$BUILD_SHA","schemaVersion":"$NEXUS_SCHEMA_VERSION","schemaHash":"$NEXUS_SCHEMA_HASH","dependencyHash":"$DEPENDENCY_HASH","releaseId":"$NEXUS_RELEASE_ID","configHash":"$NEXUS_CONFIG_HASH","runtimePolicyHash":"$NEXUS_RUNTIME_POLICY_HASH","configHashMode":"immutable-release-defaults-v1","runtimeTreeHash":"$RUNTIME_TREE_HASH","playwrightVersion":"$NEXUS_PLAYWRIGHT_VERSION","chromiumRevision":"$NEXUS_CHROMIUM_REVISION"}
EOF

if [ "$DISTRIBUTION" = "false" ]; then
  printf 'NOT_FOR_DISTRIBUTION\n' > "$APP/Contents/Resources/ASSEMBLE_ONLY"
  codesign --force --options runtime --sign - "$APP/Contents/MacOS/NexusDesktop"
  codesign --force --options runtime --sign - "$APP"
  codesign --verify --deep --strict --verbose=2 "$APP"
  "$SOURCE/mac-app/verify-release-artifact.sh" --assemble-only "$APP"
  echo "Assembled non-distributable validation app: $APP"
  exit 0
fi

# Distribution signing of the Swift shell and outer bundle, then notarization.
codesign --force --options runtime --timestamp \
  --sign "$SIGN_IDENTITY" "$APP/Contents/MacOS/NexusDesktop"
codesign --force --options runtime --timestamp \
  --sign "$SIGN_IDENTITY" "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"

NOTARY_ZIP="$STAGE/Nexus-notary.zip"
ditto -c -k --keepParent "$APP" "$NOTARY_ZIP"
xcrun notarytool submit "$NOTARY_ZIP" \
  --keychain-profile "$NEXUS_NOTARY_KEYCHAIN_PROFILE" \
  --wait
xcrun stapler staple "$APP"
xcrun stapler validate "$APP"
spctl --assess --type execute --verbose=2 "$APP"
ditto -c -k --keepParent "$APP" "$ZIP"
shasum -a 256 "$ZIP" > "$ZIP.sha256"
"$SOURCE/mac-app/verify-release-artifact.sh" --distribution "$APP" "$ZIP"

echo "Signed, notarized and stapled release: $APP"
echo "Distribution archive: $ZIP"
