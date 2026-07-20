#!/usr/bin/env bash
set -euo pipefail
set +x

MODE="${1:-}"
APP="${2:-}"
ZIP="${3:-}"

case "$MODE" in
  --assemble-only|--distribution) ;;
  *)
    echo "usage: $0 --assemble-only|--distribution <Nexus.app> [Nexus.zip]" >&2
    exit 64
    ;;
esac

fail() {
  echo "release artifact verification failed: $*" >&2
  exit 1
}

for tool in codesign file lipo node otool plutil realpath rg shasum; do
  command -v "$tool" >/dev/null 2>&1 || fail "required tool is missing: $tool"
done

[ -d "$APP" ] || fail "app bundle does not exist: $APP"
APP="$(cd "$(dirname "$APP")" && pwd)/$(basename "$APP")"
CONTENTS="$APP/Contents"
RUNTIME="$CONTENTS/Resources/runtime"
INFO="$CONTENTS/Info.plist"
RUNTIME_MANIFEST="$RUNTIME/runtime-manifest.json"
RELEASE_MANIFEST="$CONTENTS/Resources/release-manifest.json"
TARGET_ARCH="${NEXUS_RUNTIME_ARCH:-arm64}"

[ -f "$INFO" ] || fail "Info.plist is missing"
[ -x "$CONTENTS/MacOS/NexusDesktop" ] || fail "main executable is missing"
[ -f "$RUNTIME/.nexus-packaged-runtime" ] || fail "packaged-runtime marker is missing"
[ -f "$RUNTIME/.nexus-release-build" ] || fail "immutable release identity is missing"
[ -f "$RUNTIME_MANIFEST" ] || fail "runtime manifest is missing"
[ -f "$RELEASE_MANIFEST" ] || fail "release manifest is missing"

embedded_python="$RUNTIME/python/bin/python3.11"
[ -x "$embedded_python" ] || fail "embedded Python executable is missing"
python_version="$(
  PYTHONHOME="$RUNTIME/python" "$embedded_python" -I -c \
    'import decimal, lzma, platform, sqlite3, ssl; assert lzma.FORMAT_XZ >= 0; assert decimal.getcontext().prec > 0; print(platform.python_version())'
)" || fail "embedded Python is not relocatable/executable"
[ "$python_version" = "3.11.15" ] \
  || fail "embedded Python version mismatch: $python_version"

[ "$(plutil -extract CFBundleIdentifier raw -o - "$INFO")" = "com.nexus.desktop" ] \
  || fail "unexpected bundle identifier"
[ -n "$(plutil -extract CFBundleShortVersionString raw -o - "$INFO")" ] \
  || fail "short version is missing"
[ -n "$(plutil -extract CFBundleVersion raw -o - "$INFO")" ] \
  || fail "build number is missing"

if [ "$MODE" = "--distribution" ]; then
  [ ! -e "$CONTENTS/Resources/ASSEMBLE_ONLY" ] \
    || fail "distribution artifact contains the assemble-only marker"
else
  [ -f "$CONTENTS/Resources/ASSEMBLE_ONLY" ] \
    || fail "validation artifact is not marked assemble-only"
  grep -qx 'NOT_FOR_DISTRIBUTION' "$CONTENTS/Resources/ASSEMBLE_ONLY" \
    || fail "assemble-only marker is malformed"
fi

for forbidden in '.env.local' 'runtime.env' 'nexus-v3.db' 'Cookies' 'Login Data' 'INSTALL_RECEIPT.json'; do
  if find "$RUNTIME" -name "$forbidden" -print -quit | grep -q .; then
    fail "forbidden local state in bundle: $forbidden"
  fi
done
if find "$RUNTIME" \( -path '*/.nexus-data/*' -o -path '*/nexus-profile/*' \) \
  -print -quit | grep -q .; then
  fail "local runtime or browser profile entered the app bundle"
fi

while IFS= read -r link; do
  raw_target="$(readlink "$link")"
  case "$raw_target" in
    /*) fail "absolute symlink in runtime: $link -> $raw_target" ;;
  esac
  resolved="$(realpath "$link" 2>/dev/null || true)"
  case "$resolved" in
    "$RUNTIME"/*) ;;
    *) fail "symlink escapes packaged runtime: $link -> $raw_target" ;;
  esac
done < <(find "$RUNTIME" -type l -print)

schema_version="$(
  find "$RUNTIME/prisma/sqlite-migrations" -maxdepth 1 -type f -name '*.sql' -print \
    | LC_ALL=C sort \
    | tail -n 1 \
    | xargs basename
)"
[ -n "$schema_version" ] || fail "packaged migration set is empty"
schema_hash_material=""
while IFS= read -r migration; do
  schema_hash_material+="$(basename "$migration"):$(shasum -a 256 "$migration" | awk '{print $1}')"
  schema_hash_material+=$'\n'
done < <(
  find "$RUNTIME/prisma/sqlite-migrations" -maxdepth 1 -type f -name '*.sql' -print \
    | LC_ALL=C sort
)
schema_hash="$(printf '%s' "$schema_hash_material" | shasum -a 256 | awk '{print $1}')"

dependency_hash="$(
  {
    shasum -a 256 "$RUNTIME/package-lock.json"
    shasum -a 256 "$RUNTIME/worker/package-lock.json"
    shasum -a 256 "$RUNTIME/mac-app/skyvern-requirements.lock"
    shasum -a 256 "$RUNTIME/mac-app/runtime-versions.env"
  } | shasum -a 256 | awk '{print $1}'
)"

tree_hash="$(
  (
    cd "$RUNTIME"
    find . \( -type f -o -type l \) -print \
      | LC_ALL=C sort \
      | while IFS= read -r entry; do
          relative="${entry#./}"
          if [ -L "$entry" ]; then
            printf 'L:%s:%s\n' "$relative" "$(readlink "$entry")"
          else
            printf 'F:%s:' "$relative"
            shasum -a 256 "$entry" | awk '{print $1}'
          fi
        done
  ) | shasum -a 256 | awk '{print $1}'
)"

node - "$MODE" "$RUNTIME" "$RUNTIME_MANIFEST" "$RELEASE_MANIFEST" \
  "$schema_version" "$schema_hash" "$dependency_hash" "$tree_hash" <<'NODE'
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const [
  ,
  ,
  mode,
  runtime,
  runtimeManifestPath,
  releaseManifestPath,
  schemaVersion,
  schemaHash,
  dependencyHash,
  treeHash,
] = process.argv;
const runtimeManifest = JSON.parse(fs.readFileSync(runtimeManifestPath, 'utf8'));
const releaseManifest = JSON.parse(fs.readFileSync(releaseManifestPath, 'utf8'));
const sha256 = (filename) => crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
const fail = (message) => {
  process.stderr.write(`release artifact verification failed: ${message}\n`);
  process.exit(1);
};
const isHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const commitValid = mode === '--distribution'
  ? typeof releaseManifest.commitId === 'string' && /^[a-f0-9]{40}$/.test(releaseManifest.commitId)
  : typeof releaseManifest.commitId === 'string' && /^assemble-[a-f0-9]{64}$/.test(releaseManifest.commitId);

if (runtimeManifest.formatVersion !== 2 || releaseManifest.formatVersion !== 1) fail('manifest version mismatch');
if (!commitValid || runtimeManifest.commitId !== releaseManifest.commitId) fail('commit identity mismatch');
if (releaseManifest.schemaVersion !== schemaVersion || releaseManifest.schemaHash !== schemaHash) {
  fail('schema identity mismatch');
}
if (releaseManifest.dependencyHash !== dependencyHash || runtimeManifest.dependencyHash !== dependencyHash) {
  fail('dependency identity mismatch');
}
if (releaseManifest.runtimeTreeHash !== treeHash || !isHash(treeHash)) fail('runtime tree hash mismatch');
if (
  typeof releaseManifest.releaseId !== 'string'
  || !releaseManifest.releaseId.includes(releaseManifest.commitId)
  || !releaseManifest.releaseId.includes(schemaVersion)
) {
  fail('release id is not bound to commit and schema');
}
if (releaseManifest.configHashMode !== 'installation-runtime-bound') fail('config hash binding mode is missing');

const binaries = [
  ['node', runtimeManifest.node, 'bin/node'],
  ['python', runtimeManifest.python, 'python/bin/python3.11'],
  ['uv', runtimeManifest.uv, 'bin/uv'],
  ['chromium', runtimeManifest.playwright?.chromiumExecutable],
  ['headless shell', runtimeManifest.playwright?.headlessShell],
  ['ffmpeg', runtimeManifest.playwright?.ffmpeg],
];
for (const [label, record, defaultPath] of binaries) {
  if (!record || !isHash(record.sha256)) fail(`${label} manifest entry is invalid`);
  const relativePath = record.path || defaultPath;
  if (typeof relativePath !== 'string' || path.isAbsolute(relativePath) || relativePath.split('/').includes('..')) {
    fail(`${label} path escapes runtime`);
  }
  const filename = path.resolve(runtime, relativePath);
  if (filename !== runtime && !filename.startsWith(`${path.resolve(runtime)}${path.sep}`)) {
    fail(`${label} path escapes runtime`);
  }
  if (!fs.existsSync(filename) || sha256(filename) !== record.sha256) fail(`${label} checksum mismatch`);
}
if (
  runtimeManifest.playwright?.version !== releaseManifest.playwrightVersion
  || runtimeManifest.playwright?.chromiumRevision !== releaseManifest.chromiumRevision
) {
  fail('Playwright identity mismatch');
}
NODE

mach_o_list="$(mktemp "${TMPDIR:-/tmp}/nexus-release-mach-o.XXXXXX")"
cleanup() {
  rm -f "$mach_o_list"
  if [ -n "${EXTRACTED:-}" ]; then
    rm -rf "$EXTRACTED"
  fi
}
trap cleanup EXIT INT TERM HUP

find "$APP" -type f \( -perm -111 -o -name '*.node' -o -name '*.dylib' -o -name '*.so' \) \
  -print \
  | while IFS= read -r candidate; do
      file "$candidate" | grep -q 'Mach-O' && printf '%s\n' "$candidate"
    done > "$mach_o_list"
[ -s "$mach_o_list" ] || fail "bundle contains no Mach-O code"

outer_details="$(codesign -dvvv "$APP" 2>&1)"
grep -Eq 'flags=.*runtime' <<< "$outer_details" || fail "outer app lacks hardened runtime"
outer_entitlements="$(codesign -d --entitlements - "$APP" 2>&1 || true)"
if grep -Eq 'allow-jit|allow-unsigned-executable-memory|disable-library-validation|get-task-allow' \
  <<< "$outer_entitlements"; then
  fail "Swift shell has privileged runtime entitlements"
fi

team_identifier=""
if [ "$MODE" = "--distribution" ]; then
  team_identifier="$(sed -n 's/^TeamIdentifier=//p' <<< "$outer_details" | head -n 1)"
  [ -n "$team_identifier" ] && [ "$team_identifier" != "not set" ] \
    || fail "Developer ID team identifier is missing"
  grep -q '^Authority=Developer ID Application:' <<< "$outer_details" \
    || fail "outer app is not signed with Developer ID Application"
else
  grep -q 'Signature=adhoc' <<< "$outer_details" || fail "validation artifact is not ad-hoc signed"
fi

while IFS= read -r executable; do
  lipo "$executable" -verify_arch "$TARGET_ARCH" >/dev/null 2>&1 \
    || fail "Mach-O lacks target architecture $TARGET_ARCH: $executable"
  codesign --verify --strict --verbose=2 "$executable" >/dev/null 2>&1 \
    || fail "invalid nested code signature: $executable"
  details="$(codesign -dvvv "$executable" 2>&1)"
  grep -Eq 'flags=.*runtime' <<< "$details" || fail "nested code lacks hardened runtime: $executable"
  dylib_loads="$(otool -m -L "$executable")" \
    || fail "could not inspect dylib dependencies: $executable"
  if awk '$1 ~ /^\/opt\/homebrew\// { found=1 } END { exit !found }' <<< "$dylib_loads"; then
    fail "nested code retains a Homebrew dylib dependency: $executable"
  fi
  nested_entitlements="$(codesign -d --entitlements - "$executable" 2>&1 || true)"
  if [ "$MODE" = "--distribution" ]; then
    grep -q "^TeamIdentifier=$team_identifier$" <<< "$details" \
      || fail "nested code has a different signing team: $executable"
    grep -q '^Authority=Developer ID Application:' <<< "$details" \
      || fail "nested code is not Developer ID signed: $executable"
    if grep -Eq 'disable-library-validation|get-task-allow|allow-dyld-environment-variables|disable-executable-page-protection' \
      <<< "$nested_entitlements"; then
      fail "distribution nested code contains a forbidden hardened-runtime exception: $executable"
    fi
  elif grep -q 'com.apple.security.cs.disable-library-validation' <<< "$nested_entitlements"; then
    case "$executable" in
      "$RUNTIME/python/Frameworks/Python.framework/Versions/3.11/bin/python3.11"|\
      "$RUNTIME/python/Frameworks/Python.framework/Versions/3.11/Resources/Python.app/Contents/MacOS/Python"|\
      "$RUNTIME/bin/node")
        ;;
      *)
        fail "unexpected beta library-validation exception: $executable"
        ;;
    esac
  fi
done < "$mach_o_list"

node_entitlements="$(codesign -d --entitlements - "$RUNTIME/bin/node" 2>&1 || true)"
grep -q 'com.apple.security.cs.allow-jit' <<< "$node_entitlements" \
  || fail "Node lacks its required JIT entitlement"
if grep -Eq 'get-task-allow|allow-dyld-environment-variables|disable-executable-page-protection' \
  <<< "$node_entitlements"; then
  fail "Node contains a forbidden hardened-runtime exception"
fi
if [ "$MODE" = "--distribution" ]; then
  grep -q 'com.apple.security.cs.disable-library-validation' <<< "$node_entitlements" \
    && fail "distribution Node disables library validation"
else
  grep -q 'com.apple.security.cs.disable-library-validation' <<< "$node_entitlements" \
    || fail "ad-hoc validation Node cannot load packaged native modules"
fi

codesign --verify --deep --strict --verbose=2 "$APP" >/dev/null \
  || fail "bundle signature verification failed"

if [ "$MODE" = "--distribution" ]; then
  command -v spctl >/dev/null 2>&1 || fail "spctl is unavailable"
  command -v xcrun >/dev/null 2>&1 || fail "xcrun is unavailable"
  [ -f "$ZIP" ] || fail "distribution archive is missing: $ZIP"
  [ -f "$ZIP.sha256" ] || fail "distribution archive checksum is missing"
  (
    cd "$(dirname "$ZIP")"
    shasum -a 256 -c "$(basename "$ZIP.sha256")" >/dev/null
  ) || fail "distribution archive checksum mismatch"
  xcrun stapler validate "$APP" >/dev/null 2>&1 || fail "notarization ticket is not stapled"
  spctl --assess --type execute --verbose=4 "$APP" >/dev/null 2>&1 \
    || fail "Gatekeeper rejected the app"

  EXTRACTED="$(mktemp -d "${TMPDIR:-/tmp}/nexus-release-extract.XXXXXX")"
  ditto -x -k "$ZIP" "$EXTRACTED"
  extracted_app="$EXTRACTED/Nexus.app"
  [ -d "$extracted_app" ] || fail "archive does not contain Nexus.app at its root"
  codesign --verify --deep --strict --verbose=2 "$extracted_app" >/dev/null \
    || fail "archive did not preserve the bundle signature"
  xcrun stapler validate "$extracted_app" >/dev/null 2>&1 \
    || fail "archive did not preserve the notarization ticket"
  spctl --assess --type execute --verbose=4 "$extracted_app" >/dev/null 2>&1 \
    || fail "Gatekeeper rejected the archived app"
fi

printf 'release artifact verified: %s (%s)\n' "$APP" "$MODE"
