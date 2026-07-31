#!/usr/bin/env bash
# shellcheck shell=bash
#
# Derive one immutable identity for every process in a Nexus Desktop release.
# This file is sourced only after non-secret runtime configuration has loaded.

if [ -z "${REPO:-}" ]; then
  echo "load-release-identity.sh requires REPO" >&2
  return 1 2>/dev/null || exit 1
fi

if [ -f "$REPO/.nexus-packaged-runtime" ] && [ -f "$REPO/.nexus-release-build" ]; then
  # This file is generated before the app bundle is signed. It contains only
  # non-secret immutable build identity values.
  # shellcheck disable=SC1090
  . "$REPO/.nexus-release-build"
fi

latest_migration="$(
  find "$REPO/prisma/sqlite-migrations" -maxdepth 1 -type f -name '*.sql' -print \
    | LC_ALL=C sort \
    | tail -n 1
)"
if [ -z "$latest_migration" ]; then
  echo "No packaged SQLite migrations found" >&2
  return 1 2>/dev/null || exit 1
fi

NEXUS_SCHEMA_VERSION="${NEXUS_SCHEMA_VERSION:-$(basename "$latest_migration")}"
schema_hash_material=""
while IFS= read -r migration_file; do
  schema_hash_material+="$(basename "$migration_file"):$(
    shasum -a 256 "$migration_file" | awk '{print $1}'
  )"
  schema_hash_material+=$'\n'
done < <(
  find "$REPO/prisma/sqlite-migrations" -maxdepth 1 -type f -name '*.sql' -print \
    | LC_ALL=C sort
)
NEXUS_SCHEMA_HASH="${NEXUS_SCHEMA_HASH:-$(
  printf '%s' "$schema_hash_material" | shasum -a 256 | awk '{print $1}'
)}"
NEXUS_BUILD_SHA="${NEXUS_BUILD_SHA:-$(git -C "$REPO" rev-parse HEAD 2>/dev/null || printf 'local')}"

dependency_inputs=(
  "$REPO/package-lock.json"
  "$REPO/worker/package-lock.json"
  "$REPO/mac-app/skyvern-requirements.lock"
)
dependency_hash_input=""
for dependency_file in "${dependency_inputs[@]}"; do
  if [ ! -f "$dependency_file" ]; then
    dependency_hash_input=""
    break
  fi
  dependency_hash_input+="$(
    shasum -a 256 "$dependency_file" | awk '{print $1}'
  )"
  dependency_hash_input+=$'\n'
done
if [ -n "$dependency_hash_input" ]; then
  NEXUS_DEPENDENCY_HASH="${NEXUS_DEPENDENCY_HASH:-$(
    printf '%s' "$dependency_hash_input" | shasum -a 256 | awk '{print $1}'
  )}"
else
  # Readiness treats this marker as a release blocker. Development remains
  # possible, but an unlocked artifact can never be reported production-ready.
  NEXUS_DEPENDENCY_HASH="${NEXUS_DEPENDENCY_HASH:-UNLOCKED}"
fi

stagehand_enabled="${STAGEHAND_ENABLED:-false}"
stagehand_owned="${STAGEHAND_LOCAL_OWNED:-true}"
skyvern_enabled="${SKYVERN_ENABLED:-false}"
headless="${HEADLESS:-true}"
config_material="$(
  printf '%s\n' \
    "mode=desktop" \
    "user=${NEXUS_LOCAL_USER_EMAIL:-}" \
    "browser.concurrency=1" \
    "browser.stagehandEnabled=$stagehand_enabled" \
    "browser.stagehandOwned=$stagehand_owned" \
    "browser.skyvernEnabled=$skyvern_enabled" \
    "browser.headless=$headless" \
    "model.normal=${NEXUS_NORMAL_MODEL:-deepseek/deepseek-v4-flash}" \
    "model.vision=${NEXUS_VISION_MODEL:-qwen/qwen3-vl-8b-instruct}" \
    "budget.daily=${NEXUS_DAILY_BUDGET_USD:-0.03}" \
    "budget.mission=${NEXUS_RUN_BUDGET_USD:-0.01}" \
    "budget.vision=${NEXUS_VISION_BUDGET_USD:-0.005}"
)"
NEXUS_CONFIG_HASH="${NEXUS_CONFIG_HASH:-$(
  printf '%s' "$config_material" | shasum -a 256 | awk '{print $1}'
)}"

package_version="$(
  /usr/bin/sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$REPO/package.json" \
    | head -n 1
)"
NEXUS_RELEASE_ID="${NEXUS_RELEASE_ID:-nexus-${package_version:-0}-${NEXUS_BUILD_SHA}-${NEXUS_SCHEMA_VERSION}}"

export NEXUS_RELEASE_ID NEXUS_BUILD_SHA NEXUS_SCHEMA_VERSION
export NEXUS_SCHEMA_HASH NEXUS_CONFIG_HASH NEXUS_DEPENDENCY_HASH
