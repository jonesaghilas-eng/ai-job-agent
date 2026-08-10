#!/usr/bin/env bash
set -euo pipefail

# Self-contained G5/G7/G3-style isolated scenario matrix.
# - Starts a test-portal on a random loopback port.
# - Starts Nexus on a fresh mktemp SQLite database.
# - Uses test@example.com and generated secrets; no keychain or ~/.nexus-data.
# - Disables Stagehand, Skyvern and model spend (budgets = 0).
# - Tracks and stops every process it starts.
# - Preserves logs on failure; cleans temp state on success.
# - Confirms the real global pause file is unchanged.

REPO="${NEXUS_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$REPO"

fail() {
  echo "[matrix] FAILED: $*" >&2
  if [ -n "${LOG_DIR:-}" ]; then
    echo "[matrix] logs preserved in $LOG_DIR" >&2
  fi
  exit 1
}

REAL_PAUSE_FILE="${HOME:?}/.nexus-data/paused"
PAUSE_SNAPSHOT=""

if [ -f "$REAL_PAUSE_FILE" ]; then
  PAUSE_SNAPSHOT="$(shasum -a 256 "$REAL_PAUSE_FILE" | awk '{print $1}')"
else
  fail "real pause file $REAL_PAUSE_FILE is missing"
fi

MATRIX_LOCK="/tmp/nexus-isolated-matrix.lock"
MATRIX_NONCE="$(openssl rand -hex 8)"

acquire_matrix_lock() {
  if (set -C; printf '%s:%s\n' "$$" "$MATRIX_NONCE" > "$MATRIX_LOCK") 2>/dev/null; then
    return 0
  fi
  local owner nonce
  owner="$(sed -n '1p' "$MATRIX_LOCK" 2>/dev/null | cut -d: -f1)"
  nonce="$(sed -n '1p' "$MATRIX_LOCK" 2>/dev/null | cut -d: -f2)"
  if [ -n "$owner" ] && [ "$owner" != "$$" ] && kill -0 "$owner" 2>/dev/null; then
    fail "another isolated matrix is already running (lock owner $owner: $MATRIX_LOCK)"
  fi
  if [ -n "$nonce" ] && [ "$nonce" = "$MATRIX_NONCE" ]; then
    fail "this matrix process already holds the lock"
  fi
  echo "[matrix] recovering stale lock (owner $owner, nonce $nonce)" >&2
  rm -f "$MATRIX_LOCK"
  (set -C; printf '%s:%s\n' "$$" "$MATRIX_NONCE" > "$MATRIX_LOCK") 2>/dev/null \
    || fail "could not acquire matrix lock after stale lock recovery"
}
acquire_matrix_lock

free_port() {
  local base="${1:-32100}" range="${2:-100}"
  python3 - "$base" "$range" <<'PY'
import socket, sys
base = int(sys.argv[1])
range_ = int(sys.argv[2])
for port in range(base, base + range_):
  with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
    try:
      s.bind(('127.0.0.1', port))
      print(port)
      break
    except OSError:
      continue
else:
  print(0)
PY
}

STATE_DIR="$(mktemp -d /tmp/nexus-isolated-matrix.XXXXXX)"
LOG_DIR="$STATE_DIR/logs"
PORT_LOCK_DIR="$STATE_DIR/port-locks"
mkdir -p "$LOG_DIR" "$PORT_LOCK_DIR" "$STATE_DIR/worker-profile" "$STATE_DIR/uploads"

DATABASE_URL="file:${STATE_DIR}/nexus-v3.db"

# Generated secrets; nothing is read from the macOS Keychain.
export WORKER_SECRET="$(openssl rand -hex 32)"
export APP_ENCRYPTION_KEY="$(openssl rand -base64 32)"
export NEXUS_DESKTOP_BOOTSTRAP_TOKEN="$(openssl rand -hex 32)"
export NEXUS_SESSION_SECRET="$(openssl rand -hex 32)"

# Identity for the standalone server and health/schema consistency.
# shellcheck disable=SC1091
REPO="$REPO" source "$REPO/mac-app/load-release-identity.sh" >/dev/null 2>&1 || true

export REPO
export NEXUS_REPO="$REPO"
export NEXUS_STATE_DIR="$STATE_DIR"
# APP_URL, PORTAL_URL and NEXUS_LOCAL_PORT are set once the test services have
# bound real ports (see start_node_service below).
export DATABASE_URL
export NEXUS_LOCAL_USER_EMAIL='test@example.com'
export NEXUS_LOCAL_USER_NAME='Test Candidate'
export NEXUS_LOCAL_MODE=true
export NEXT_PUBLIC_NEXUS_LOCAL_MODE=true
export NEXUS_DESKTOP_RUNTIME=false
export STAGEHAND_ENABLED=false
export SKYVERN_ENABLED=false
export HEADLESS=true
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$REPO/playwright-browsers}"
export USER_DATA_DIR="$STATE_DIR/worker-profile"
export WORKER_LOG_DIR="$LOG_DIR"
export POLL_INTERVAL_MS=1000
export WORKER_CONCURRENCY=1
# Budgets are positive so the worker can process jobs; with Stagehand/Skyvern
# and expensive model paths off, the actual spend stays at $0.
export NEXUS_DAILY_BUDGET_USD=0.001
export NEXUS_RUN_BUDGET_USD=0.001
export NEXUS_VISION_BUDGET_USD=0.001
export NEXUS_NORMAL_MODEL='deepseek/deepseek-v4-flash'
export NEXUS_VISION_MODEL='qwen/qwen3-vl-8b-instruct'
export AUTO_SOURCE_ENABLED=false
export AUTO_TRIGGER_EVERY_MS=0
export NEXUS_ISOLATED_RUNTIME=true
export NEXUS_ISOLATED_STATE_DIR="$STATE_DIR"
export NEXUS_USE_EXISTING_WORKER=true

PORTAL_PID=''
SERVER_PID=''
WORKER_PID=''

recursive_pids() {
  local parent="$1"
  # macOS ps: child pid, then parent pid
  ps -ax -o pid,ppid | awk -v p="$parent" '$2 == p {print $1}'
}

kill_tree() {
  local parent="$1"
  [ -n "$parent" ] || return 0
  local child
  for child in $(recursive_pids "$parent"); do
    kill_tree "$child"
  done
  if kill -0 "$parent" 2>/dev/null; then
    kill -TERM "$parent" 2>/dev/null || true
  fi
}

kill_tree_force() {
  local parent="$1"
  [ -n "$parent" ] || return 0
  local child
  for child in $(recursive_pids "$parent"); do
    kill_tree_force "$child"
  done
  if kill -0 "$parent" 2>/dev/null; then
    kill -9 "$parent" 2>/dev/null || true
  fi
}

# Bind the given port and keep a lightweight Python listener alive so another
# process cannot steal the port between the probe and the real server bind.
claim_port() {
  local port="$1"
  python3 - "$port" "$PORT_LOCK_DIR" <<'PY' &
import socket, sys, os, signal
port = int(sys.argv[1])
lock_dir = sys.argv[2]
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    sock.bind(('127.0.0.1', port))
    sock.listen(1)
    lock = os.path.join(lock_dir, f'port-{port}.lock')
    with open(lock, 'w') as f:
        f.write(str(os.getpid()))
    def cleanup(signum, frame):
        try:
            sock.close()
        except Exception:
            pass
        os._exit(0)
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, cleanup)
    while True:
        try:
            conn, _ = sock.accept()
            conn.close()
        except Exception:
            break
except Exception:
    pass
PY
  CLAIMER_PID=$!
}

release_port() {
  local pid="$1"
  [ -n "$pid" ] || return 0
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}

start_node_service() {
  local name="$1" port_var="$2" pid_var="$3" log="$4" command="$5" free_base="${6:-32100}" free_range="${7:-100}"
  local max_attempts=5
  for i in $(seq 1 "$max_attempts"); do
    local port
    port="$(free_port "$free_base" "$free_range")"
    [ "$port" != "0" ] || continue

    local claimer
    # Reserve the port so no other process can take it before the server binds.
    # claim_port backgrounds a child in the current shell and sets CLAIMER_PID.
    claim_port "$port"
    claimer="$CLAIMER_PID"
    sleep 0.2
    if ! kill -0 "$claimer" 2>/dev/null; then
      echo "[matrix] port $port became unavailable before reservation, retrying" >&2
      continue
    fi

    # Release the claimer and start the real service in the same port window.
    release_port "$claimer"
    : > "$log"
    eval "export $port_var=$port"
    local pid
    eval "$command" &
    pid=$!
    sleep 1
    if ! kill -0 "$pid" 2>/dev/null; then
      # Process died immediately; inspect log for a bind error and retry.
      if grep -qiE 'EADDRINUSE|address already in use|listen.*error|port.*in use' "$log" 2>/dev/null; then
        echo "[matrix] $name failed to bind port $port, retrying ($i/$max_attempts)" >&2
        continue
      fi
      fail "$name exited before health check; see $log"
    fi
    eval "export $pid_var=$pid"
    echo "[matrix] $name started on port $port (pid $pid)" >&2
    return 0
  done
  fail "could not start $name after $max_attempts port-bind attempts"
}

stop_services() {
  echo "[matrix] stopping services..." >&2
  if [ -n "$PORTAL_PID" ]; then kill_tree "$PORTAL_PID"; fi
  if [ -n "$SERVER_PID" ]; then kill_tree "$SERVER_PID"; fi
  if [ -n "$WORKER_PID" ]; then kill_tree "$WORKER_PID"; fi
  sleep 0.5
  if [ -n "$PORTAL_PID" ]; then kill_tree_force "$PORTAL_PID"; fi
  if [ -n "$SERVER_PID" ]; then kill_tree_force "$SERVER_PID"; fi
  if [ -n "$WORKER_PID" ]; then kill_tree_force "$WORKER_PID"; fi
}

safe_remove_state_dir() {
  local target="$1"
  if [ -z "$target" ] || [ ! -e "$target" ]; then
    return 0
  fi
  local real
  real="$(python3 -c "import os, sys; print(os.path.realpath(sys.argv[1]))" "$target")"
  local real_parent
  real_parent="$(python3 -c "import os, sys; print(os.path.dirname(os.path.realpath(sys.argv[1])))" "$target")"
  local base
  base="$(basename "$real")"
  local real_target
  real_target="$(python3 -c "import os, sys; print(os.path.realpath(sys.argv[1]))" "$target")"

  # macOS /tmp is a symlink to /private/tmp; compare real paths and allow both.
  if [ -L "$target" ]; then
    echo "[matrix] refusing to remove a state dir that is a symbolic link" >&2
    return 1
  fi
  if ! [[ "$base" =~ ^nexus-isolated-matrix[.-] ]]; then
    echo "[matrix] refusing to remove state dir with unexpected basename: $base" >&2
    return 1
  fi
  if [ "$real_parent" != "/private/tmp" ] && [ "$real_parent" != "/tmp" ]; then
    echo "[matrix] refusing to remove state dir outside temp: $real_parent" >&2
    return 1
  fi
  rm -rf "$real_target"
}

cleanup() {
  local code="$?"
  stop_services
  if [ "$code" -eq 0 ]; then
    if safe_remove_state_dir "$STATE_DIR"; then
      echo "[matrix] temp state cleaned" >&2
    else
      echo "[matrix] temp state left at $STATE_DIR for safety" >&2
      code=1
    fi
  else
    echo "[matrix] temp state left at $STATE_DIR for debugging" >&2
  fi
  if [ -n "$PAUSE_SNAPSHOT" ]; then
    local after
    after="$(shasum -a 256 "$REAL_PAUSE_FILE" 2>/dev/null | awk '{print $1}' || true)"
    if [ "$after" = "$PAUSE_SNAPSHOT" ]; then
      echo "[matrix] real pause file unchanged" >&2
    else
      echo "[matrix] ERROR: real pause file $REAL_PAUSE_FILE changed" >&2
      code=1
    fi
  fi
  if [ -f "$MATRIX_LOCK" ] && [ "$(sed -n '1p' "$MATRIX_LOCK" | cut -d: -f1)" = "$$" ]; then
    rm -f "$MATRIX_LOCK"
  fi
  exit "$code"
}
trap cleanup EXIT INT TERM HUP

echo "[matrix] state=$STATE_DIR"

# Build standalone bundle by default so the matrix is self-contained and never
# runs stale code. Set NEXUS_MATRIX_SKIP_BUILD=1 to reuse an existing build.
STANDALONE_SERVER="$REPO/.next-local/standalone/server.js"
if [ ! -f "$STANDALONE_SERVER" ] || [ "${NEXUS_MATRIX_SKIP_BUILD:-}" != "1" ]; then
  echo "[matrix] building standalone bundle..." >&2
  NEXT_PUBLIC_NEXUS_LOCAL_MODE=true NEXUS_LOCAL_MODE=true \
    DATABASE_URL="$DATABASE_URL" \
    WORKER_SECRET="$WORKER_SECRET" APP_ENCRYPTION_KEY="$APP_ENCRYPTION_KEY" \
    NEXUS_DESKTOP_BOOTSTRAP_TOKEN="$NEXUS_DESKTOP_BOOTSTRAP_TOKEN" \
    NEXUS_SESSION_SECRET="$NEXUS_SESSION_SECRET" \
    npm run build >"$LOG_DIR/build.log" 2>&1 || fail "build failed; see $LOG_DIR/build.log"
fi

# Apply migrations to the temporary database.
DATABASE_URL="$DATABASE_URL" bash "$REPO/mac-app/apply-local-migrations.sh" >"$LOG_DIR/migrations.log" 2>&1 ||
  fail "migrations failed; see $LOG_DIR/migrations.log"

# Seed the test user.
DATABASE_URL="$DATABASE_URL" node --import tsx "$REPO/scripts/seed-isolated.ts" >"$LOG_DIR/seed.log" 2>&1 ||
  fail "seed failed; see $LOG_DIR/seed.log"

# Start the test-portal and Nexus server with port-bind retry.  A lightweight
# Python listener reserves each port until the real process can bind.
start_node_service "test-portal" "PORTAL_PORT" "PORTAL_PID" "$LOG_DIR/portal.log" \
  '(PORT="$PORTAL_PORT" UPLOAD_DIR="$STATE_DIR/uploads" exec node "$REPO/test-portal/server.js" >"$LOG_DIR/portal.log" 2>&1)' \
  32200 100

start_node_service "nexus-server" "APP_PORT" "SERVER_PID" "$LOG_DIR/next.log" \
  '(PORT="$APP_PORT" HOSTNAME="127.0.0.1" exec node "$STANDALONE_SERVER" >"$LOG_DIR/next.log" 2>&1)' \
  32100 100

APP_URL="http://127.0.0.1:${APP_PORT}"
PORTAL_URL="http://127.0.0.1:${PORTAL_PORT}"
export APP_URL PORTAL_URL NEXUS_LOCAL_PORT="$APP_PORT" NEXUS_TEST_PORTAL_PORT="$PORTAL_PORT"

echo "[matrix] app=$APP_URL portal=$PORTAL_URL" >&2

wait_for_url() {
  local url="$1" what="$2" max="${3:-60}"
  for _ in $(seq 1 "$max"); do
    # Accept any HTTP response as "up" (the API may return 503 while no
    # worker heartbeat exists yet). Connection-refused is the only real failure.
    if curl -sS --max-time 3 "$url" >/dev/null 2>&1; then
      echo "[matrix] $what ready" >&2
      return 0
    fi
    sleep 1
  done
  return 1
}

wait_for_url "$APP_URL/api/health" "Nexus API" 120 ||
  fail "Nexus API did not start; see $LOG_DIR/next.log"
wait_for_url "$PORTAL_URL/admin/status" "test portal" 30 ||
  fail "test portal did not start; see $LOG_DIR/portal.log"

# Start worker in the worker package directory.
(
  cd "$REPO/worker"
  DATABASE_URL="$DATABASE_URL" APP_URL="$APP_URL" WORKER_SECRET="$WORKER_SECRET" \
    APP_ENCRYPTION_KEY="$APP_ENCRYPTION_KEY" NEXUS_REPO="$REPO" \
    NEXUS_STATE_DIR="$STATE_DIR" USER_DATA_DIR="$STATE_DIR/worker-profile" \
    STAGEHAND_ENABLED=false SKYVERN_ENABLED=false NEXUS_LOCAL_MODE=true \
    POLL_INTERVAL_MS=1000 WORKER_CONCURRENCY=1 \
    NEXUS_DAILY_BUDGET_USD=0 NEXUS_RUN_BUDGET_USD=0 NEXUS_VISION_BUDGET_USD=0 \
    PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH" \
    exec node node_modules/tsx/dist/cli.mjs src/index.ts >"$LOG_DIR/worker.log" 2>&1
) &
WORKER_PID=$!

# Give worker a moment to begin polling and establish a heartbeat.
sleep 2

if [ "${NEXUS_MATRIX_AUTONOMOUS:-false}" = "true" ]; then
  echo "[matrix] autonomous sandbox submit" >&2
  DATABASE_URL="$DATABASE_URL" node --import tsx "$REPO/scripts/set-test-autonomous.mjs" test@example.com true \
    >"$LOG_DIR/autonomous.log" 2>&1 || fail "set-test-autonomous failed"
  SCENARIO='missing-fields' DATABASE_URL="$DATABASE_URL" APP_URL="$APP_URL" PORTAL_URL="$PORTAL_URL" \
    node --import tsx "$REPO/scripts/run-scenarios.ts" >"$LOG_DIR/scenarios.log" 2>&1 ||
    fail "autonomous scenario failed; see $LOG_DIR/scenarios.log"
else
  echo "[matrix] running all failure/prepare scenarios" >&2
  DATABASE_URL="$DATABASE_URL" APP_URL="$APP_URL" PORTAL_URL="$PORTAL_URL" \
    node --import tsx "$REPO/scripts/run-scenarios.ts" >"$LOG_DIR/scenarios.log" 2>&1 ||
    fail "scenario matrix failed; see $LOG_DIR/scenarios.log"
fi

echo "[matrix] run finished successfully" >&2
echo "[matrix] scenario output:" >&2
cat "$LOG_DIR/scenarios.log" >&2
DB_PATH="${DATABASE_URL#file:}"

# Hardening assertions: the matrix must never spend money or call providers.
RUN_COST_COUNT="$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM RunCost;" 2>/dev/null || true)"
RUN_COST_USD="$(sqlite3 "$DB_PATH" "SELECT COALESCE(SUM(usd),0) FROM RunCost;" 2>/dev/null || true)"
echo "[matrix] RunCost rows/usd: ${RUN_COST_COUNT:-<unavailable>} / ${RUN_COST_USD:-<unavailable>}" >&2
if [ "${RUN_COST_COUNT:-0}" != "0" ]; then
  fail "unexpected RunCost rows found"
fi
if [ "${RUN_COST_USD:-0}" != "0" ]; then
  fail "non-zero RunCost: $RUN_COST_USD"
fi

MODEL_ATTEMPT_COUNT="$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM ModelCallAttempt WHERE status NOT IN ('NOT_DISPATCHED','BLOCKED');" 2>/dev/null || true)"
echo "[matrix] dispatched model-call attempts: ${MODEL_ATTEMPT_COUNT:-<unavailable>}" >&2
if [ "${MODEL_ATTEMPT_COUNT:-0}" != "0" ]; then
  fail "unexpected provider calls found in ModelCallAttempt"
fi

RESERVATION_COUNT="$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM BudgetReservation;" 2>/dev/null || true)"
echo "[matrix] budget reservations: ${RESERVATION_COUNT:-<unavailable>}" >&2
if [ "${RESERVATION_COUNT:-0}" != "0" ]; then
  fail "unexpected BudgetReservation rows found"
fi

EXTERNAL_RUN_COUNT="$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM ExternalAgentRun;" 2>/dev/null || true)"
echo "[matrix] external agent runs: ${EXTERNAL_RUN_COUNT:-<unavailable>}" >&2
if [ "${EXTERNAL_RUN_COUNT:-0}" != "0" ]; then
  fail "unexpected ExternalAgentRun rows found"
fi

if [ "${NEXUS_MATRIX_AUTONOMOUS:-false}" = "true" ]; then
  TASK_STATUS="$(sqlite3 "$DB_PATH" "SELECT status FROM ApplyTask ORDER BY created_at DESC LIMIT 1;" 2>/dev/null || true)"
  RUN_STATUS="$(sqlite3 "$DB_PATH" "SELECT status FROM ApplyRun ORDER BY started_at DESC LIMIT 1;" 2>/dev/null || true)"
  echo "[matrix] latest ApplyTask status: ${TASK_STATUS:-<unavailable>}, ApplyRun status: ${RUN_STATUS:-<unavailable>}" >&2
  if [ "${TASK_STATUS:-}" != "SUBMITTED_VERIFIED" ] || [ "${RUN_STATUS:-}" != "COMPLETED" ]; then
    fail "autonomous sandbox run did not reach SUBMITTED_VERIFIED/COMPLETED"
  fi

  SUBMISSION_INTENT_COUNT="$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM SubmissionIntent;" 2>/dev/null || true)"
  echo "[matrix] submission intents: ${SUBMISSION_INTENT_COUNT:-<unavailable>}" >&2
  if [ "${SUBMISSION_INTENT_COUNT:-0}" != "1" ]; then
    fail "expected exactly one SubmissionIntent"
  fi

  FINAL_GRANT_COUNT="$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM SideEffectGrant WHERE kind='FINAL_SUBMIT' AND status IN ('CONSUMED','VERIFIED');" 2>/dev/null || true)"
  echo "[matrix] consumed/verified FINAL_SUBMIT grants: ${FINAL_GRANT_COUNT:-<unavailable>}" >&2
  if [ "${FINAL_GRANT_COUNT:-0}" != "1" ]; then
    fail "expected exactly one consumed/verified FINAL_SUBMIT grant"
  fi

  FINAL_GRANT_STATUS_COUNT="$(sqlite3 "$DB_PATH" "SELECT COUNT(DISTINCT status) FROM SideEffectGrant WHERE kind='FINAL_SUBMIT';" 2>/dev/null || true)"
  if [ "${FINAL_GRANT_STATUS_COUNT:-0}" != "1" ]; then
    fail "FINAL_SUBMIT grant must have a single status (no second consumption)"
  fi

  STRONG_EVIDENCE="$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM SubmissionEvidence WHERE host_observed=1 AND strength='STRONG';" 2>/dev/null || true)"
  MEDIUM_EVIDENCE="$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM SubmissionEvidence WHERE host_observed=1 AND strength='MEDIUM';" 2>/dev/null || true)"
  echo "[matrix] host evidence: STRONG=${STRONG_EVIDENCE:-0} MEDIUM=${MEDIUM_EVIDENCE:-0}" >&2
  if [ "${STRONG_EVIDENCE:-0}" -ge "1" ]; then
    echo "[matrix] one STRONG host evidence accepted" >&2
  elif [ "${MEDIUM_EVIDENCE:-0}" -ge "2" ]; then
    echo "[matrix] two independent MEDIUM host evidence accepted" >&2
  else
    fail "expected one STRONG or two independent MEDIUM host-observed submit evidence"
  fi

  PORTAL_STATUS="$(curl -fsS --max-time 5 "${PORTAL_URL}/admin/status" 2>/dev/null || true)"
  if [ -n "$PORTAL_STATUS" ]; then
    PORTAL_RECEIVED="$(printf '%s' "$PORTAL_STATUS" | python3 -c 'import json,sys; print(len(json.load(sys.stdin).get("applications",[])))' 2>/dev/null || true)"
    echo "[matrix] test portal received submissions: ${PORTAL_RECEIVED:-<unavailable>}" >&2
    if [ "${PORTAL_RECEIVED:-0}" != "1" ]; then
      fail "expected exactly one received submission in the test portal"
    fi
  else
    echo "[matrix] warning: could not query test portal status" >&2
  fi

  DUPLICATES="$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM (SELECT user_id, job_id FROM ApplyTask WHERE status='SUBMITTED_VERIFIED' GROUP BY user_id, job_id HAVING COUNT(*) > 1);" 2>/dev/null || true)"
  echo "[matrix] duplicate submitted tasks: ${DUPLICATES:-<unavailable>}" >&2
  if [ "${DUPLICATES:-0}" != "0" ]; then
    fail "expected no duplicate submitted tasks for the same user and job"
  fi
fi
