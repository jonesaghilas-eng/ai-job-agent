#!/usr/bin/env bash
set -euo pipefail
set +x

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
STATE_DIR="${NEXUS_STATE_DIR:-$HOME/.nexus-data}"
SKYVERN_VERSION="${NEXUS_SKYVERN_VERSION:-1.0.46}"
LITELLM_VERSION="${NEXUS_SKYVERN_LITELLM_VERSION:-1.89.1}"
VENV_DIR="${SKYVERN_VENV_DIR:-$STATE_DIR/skyvern-venv}"
SKYVERN_HOME="${SKYVERN_HOME:-$STATE_DIR/skyvern-home}"
SKYVERN_ENV_FILE="${SKYVERN_ENV_FILE:-$STATE_DIR/skyvern.env}"
VERSION_FILE="$VENV_DIR/.nexus-version"
INSTALL_PROFILE="server-v1"
LOCK_FILE="${SKYVERN_REQUIREMENTS_LOCK:-$REPO/mac-app/skyvern-requirements.lock}"
WHEELHOUSE="${SKYVERN_WHEELHOUSE:-$REPO/mac-app/skyvern-wheelhouse}"
SQLITE_BOOTSTRAP_ADAPTER="${SKYVERN_SQLITE_BOOTSTRAP_ADAPTER:-$REPO/mac-app/skyvern-sqlite-bootstrap.py}"
DATABASE_FILE="$SKYVERN_HOME/.skyvern/data.db"
DATABASE_STRING="sqlite+aiosqlite:///$DATABASE_FILE"
BOOTSTRAP_LOG="$STATE_DIR/skyvern-bootstrap.log"
if [ -x "$REPO/bin/uv" ]; then
  DEFAULT_UV_BIN="$REPO/bin/uv"
else
  DEFAULT_UV_BIN="$(command -v uv || true)"
fi
if [ -x "$REPO/python/bin/python3.11" ]; then
  DEFAULT_PYTHON_BIN="$REPO/python/bin/python3.11"
else
  DEFAULT_PYTHON_BIN="$(command -v python3.11 || command -v python3.12 || command -v python3.13 || true)"
fi
UV_BIN="${UV_BIN:-$DEFAULT_UV_BIN}"
PYTHON_BIN="${SKYVERN_PYTHON_BIN:-$DEFAULT_PYTHON_BIN}"

umask 077
mkdir -p "$STATE_DIR" "$SKYVERN_HOME/.skyvern"

if [ -z "$UV_BIN" ]; then
  echo "Skyvern setup requires uv. Install uv and run this script again." >&2
  exit 1
fi

if [ -z "$PYTHON_BIN" ]; then
  echo "Skyvern setup requires Python 3.11-3.13." >&2
  exit 1
fi

EXPECTED_VERSION="$SKYVERN_VERSION-$LITELLM_VERSION-$INSTALL_PROFILE"
if [ -f "$LOCK_FILE" ]; then
  EXPECTED_VERSION="$EXPECTED_VERSION-$(shasum -a 256 "$LOCK_FILE" | awk '{print $1}')"
fi
if [ ! -f "$SQLITE_BOOTSTRAP_ADAPTER" ]; then
  echo "Pinned Nexus Skyvern SQLite adapter is missing: $SQLITE_BOOTSTRAP_ADAPTER" >&2
  exit 1
fi
EXPECTED_VERSION="$EXPECTED_VERSION-$(shasum -a 256 "$SQLITE_BOOTSTRAP_ADAPTER" | awk '{print $1}')"

if [ ! -x "$VENV_DIR/bin/skyvern" ] || [ ! -f "$VERSION_FILE" ] || [ "$(cat "$VERSION_FILE" 2>/dev/null || true)" != "$EXPECTED_VERSION" ]; then
  if [ ! -f "$LOCK_FILE" ] || [ ! -d "$WHEELHOUSE" ]; then
    echo "Pinned offline Skyvern wheelhouse is missing. Refusing a network install." >&2
    echo "Expected lock: $LOCK_FILE" >&2
    echo "Expected wheels: $WHEELHOUSE" >&2
    exit 1
  fi

  PREVIOUS_VENV="$STATE_DIR/.skyvern-venv-previous-$$"
  INSTALL_IN_PROGRESS=true
  cleanup_install() {
    if [ "$INSTALL_IN_PROGRESS" = "true" ]; then
      [ ! -d "$VENV_DIR" ] || rm -rf "$VENV_DIR"
    fi
    if [ -d "$PREVIOUS_VENV" ] && [ ! -d "$VENV_DIR" ]; then
      mv "$PREVIOUS_VENV" "$VENV_DIR"
    fi
  }
  trap cleanup_install EXIT
  if [ -d "$VENV_DIR" ]; then mv "$VENV_DIR" "$PREVIOUS_VENV"; fi
  "$UV_BIN" venv --seed --python "$PYTHON_BIN" "$VENV_DIR"
  "$VENV_DIR/bin/python" -m pip install \
    --no-index \
    --find-links "$WHEELHOUSE" \
    --require-hashes \
    --no-deps \
    -r "$LOCK_FILE"
  "$VENV_DIR/bin/python" - "$SKYVERN_VERSION" "$LITELLM_VERSION" <<'PY'
import importlib.metadata
import sys

expected_skyvern, expected_litellm = sys.argv[1:]
actual = {
    "skyvern": importlib.metadata.version("skyvern"),
    "litellm": importlib.metadata.version("litellm"),
}
if actual != {"skyvern": expected_skyvern, "litellm": expected_litellm}:
    raise SystemExit(f"Pinned package verification failed: {actual}")
PY
  printf '%s\n' "$EXPECTED_VERSION" > "$VENV_DIR/.nexus-version"
  INSTALL_IN_PROGRESS=false
  [ ! -d "$PREVIOUS_VENV" ] || rm -rf "$PREVIOUS_VENV"
  trap - EXIT
fi

if [ ! -f "$SKYVERN_ENV_FILE" ]; then
  {
    printf 'ENV=local\n'
    printf 'DATABASE_STRING=%s\n' "$DATABASE_STRING"
    printf 'HOST=127.0.0.1\n'
    printf 'BROWSER_TYPE=cdp-connect\n'
    printf 'BROWSER_STREAMING_MODE=disabled\n'
    printf 'SKYVERN_TELEMETRY=false\n'
    printf 'SIGNATURE_ALGORITHM=HS256\n'
    printf 'SIGNATURE_KEY=%s\n' "$(openssl rand -hex 32)"
    printf 'ENABLE_OPENAI=false\n'
    printf 'ENABLE_ANTHROPIC=false\n'
    printf 'ENABLE_GEMINI=false\n'
    printf 'ENABLE_OPENAI_COMPATIBLE=true\n'
    printf 'OPENAI_COMPATIBLE_MODEL_KEY=OPENAI_COMPATIBLE\n'
    printf 'OPENAI_COMPATIBLE_MODEL_NAME=qwen/qwen3-vl-8b-instruct\n'
    printf 'OPENAI_COMPATIBLE_API_KEY=NEXUS_HOST_GATEWAY_ONLY\n'
    printf 'OPENAI_COMPATIBLE_API_BASE=http://127.0.0.1:1/v1\n'
    printf 'OPENAI_COMPATIBLE_SUPPORTS_VISION=true\n'
    printf 'LLM_KEY=OPENAI_COMPATIBLE\n'
    printf 'SECONDARY_LLM_KEY=OPENAI_COMPATIBLE\n'
  } > "$SKYVERN_ENV_FILE"
  chmod 600 "$SKYVERN_ENV_FILE"
fi

: > "$BOOTSTRAP_LOG"
chmod 600 "$BOOTSTRAP_LOG"
HOME="$SKYVERN_HOME" \
SKYVERN_ENV_FILE="$SKYVERN_ENV_FILE" \
DATABASE_STRING="$DATABASE_STRING" \
SKYVERN_TELEMETRY=false \
"$VENV_DIR/bin/python" "$SQLITE_BOOTSTRAP_ADAPTER" \
  --database "$DATABASE_FILE" \
  --skyvern-version "$SKYVERN_VERSION" >> "$BOOTSTRAP_LOG" 2>&1

if ! grep -q '^SKYVERN_API_KEY=.' "$SKYVERN_ENV_FILE"; then
  if [ -f "$DATABASE_FILE" ]; then
    backup="$DATABASE_FILE.pre-bootstrap-$(date -u +%Y%m%dT%H%M%SZ)"
    cp -p "$DATABASE_FILE" "$backup"
    shasum -a 256 "$backup" > "$backup.sha256"
  fi
  HOME="$SKYVERN_HOME" \
  SKYVERN_ENV_FILE="$SKYVERN_ENV_FILE" \
  DATABASE_STRING="$DATABASE_STRING" \
  SKYVERN_TELEMETRY=false \
  "$VENV_DIR/bin/skyvern" quickstart \
    --no-postgres \
    --database-string "$DATABASE_STRING" \
    --skip-browser-install \
    --server-only \
    --install-type server \
    --non-interactive \
    --skip-llm-setup \
    --skip-mcp \
    --browser-type cdp-connect \
    --analytics-id anonymous \
    --no-start > "$BOOTSTRAP_LOG" 2>&1
fi

if ! grep -q '^SKYVERN_API_KEY=.' "$SKYVERN_ENV_FILE"; then
  echo "Skyvern SQLite bootstrap failed without deleting or replacing its database. See $BOOTSTRAP_LOG." >&2
  exit 1
fi

chmod 600 "$SKYVERN_ENV_FILE"
printf 'Skyvern %s is ready in %s (SQLite: %s).\n' "$SKYVERN_VERSION" "$VENV_DIR" "$DATABASE_FILE"
