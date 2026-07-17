import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repo = path.resolve(import.meta.dirname, '../..');

test('desktop startup fails closed and never clears the pause kill-switch', () => {
  const script = fs.readFileSync(path.join(repo, 'mac-app/run-local-stack.sh'), 'utf8');
  const pauseGuard = script.indexOf('if [ -f "$PAUSE_FILE" ]; then');
  const firstServiceMutation = script.indexOf('launchctl bootout');

  assert.ok(pauseGuard >= 0, 'startup must check the pause marker');
  assert.ok(firstServiceMutation > pauseGuard, 'pause must be checked before service mutation');
  assert.doesNotMatch(script, /\b(?:rm|mv)\s+(?:-[^\n]+\s+)*["']?\$STATE_DIR\/paused\b/);
  assert.match(script, /exit 75/);
});

test('desktop service waits while paused instead of starting children', () => {
  const script = fs.readFileSync(path.join(repo, 'mac-app/nexus-desktop-service.sh'), 'utf8');
  const pauseWait = script.indexOf('while [ -f "$PAUSE_FILE" ]; do');
  const startChildren = script.indexOf('start_poller()');

  assert.ok(pauseWait >= 0, 'service must honor the pause marker');
  assert.ok(startChildren > pauseWait, 'pause wait must happen before child startup');
});

test('desktop service self-heals a missing non-secret runtime identity', () => {
  const service = fs.readFileSync(path.join(repo, 'mac-app/nexus-desktop-service.sh'), 'utf8');
  const migration = fs.readFileSync(path.join(repo, 'mac-app/migrate-secrets-to-keychain.sh'), 'utf8');
  const createRuntime = service.indexOf('if [ ! -f "$RUNTIME_ENV" ]; then');
  const clearLegacyIdentity = service.indexOf('unset NEXUS_LOCAL_USER_EMAIL NEXUS_LOCAL_USER_NAME');
  const sourceRuntime = service.indexOf('source "$RUNTIME_ENV"');
  const createIdentity = service.indexOf('NEXUS_LOCAL_USER_EMAIL=nexus-%s@device.invalid');

  assert.ok(createRuntime >= 0, 'service must create runtime.env on first direct launch');
  assert.ok(clearLegacyIdentity > createRuntime && clearLegacyIdentity < sourceRuntime,
    'legacy development identity must be cleared before runtime.env is sourced');
  assert.ok(sourceRuntime > createRuntime, 'runtime.env must exist before it is sourced');
  assert.ok(createIdentity > sourceRuntime, 'missing device identity must be persisted after loading settings');
  assert.match(migration, /STATE_DIR="\$\{NEXUS_STATE_DIR:-\$\{HOME:\?\}\/\.nexus-data\}"/);
  assert.doesNotMatch(migration, /RUNTIME_ENV="\$HOME\/\.nexus-data/);
});

test('an already-loaded desktop service can rebuild without booting itself out', () => {
  const service = fs.readFileSync(path.join(repo, 'mac-app/nexus-desktop-service.sh'), 'utf8');
  const stack = fs.readFileSync(path.join(repo, 'mac-app/run-local-stack.sh'), 'utf8');
  assert.match(service, /NEXUS_IN_SERVICE_BOOTSTRAP=true/);
  assert.match(stack, /IN_SERVICE_BOOTSTRAP="\$\{NEXUS_IN_SERVICE_BOOTSTRAP:-false\}"/);
  const guard = stack.indexOf('if [ "$IN_SERVICE_BOOTSTRAP" != "true" ]; then');
  const bootout = stack.indexOf('launchctl bootout', guard);
  const buildOnlyExit = stack.indexOf('if [ "$IN_SERVICE_BOOTSTRAP" = "true" ]; then');
  assert.ok(guard >= 0 && bootout > guard, 'destructive service mutation must be guarded');
  assert.ok(buildOnlyExit > bootout, 'in-service bootstrap must exit before launchd reinstall');
});

test('desktop verification uses isolated state, port and launchd labels', () => {
  const launcher = fs.readFileSync(path.join(repo, 'script/build_and_run.sh'), 'utf8');
  const stack = fs.readFileSync(path.join(repo, 'mac-app/run-local-stack.sh'), 'utf8');
  const plist = fs.readFileSync(path.join(repo, 'mac-app/com.nexus.desktop.local.plist'), 'utf8');
  const nativeRuntime = fs.readFileSync(
    path.join(repo, 'mac-app/Sources/NexusDesktop/Services/RuntimeEnvironment.swift'),
    'utf8',
  );

  assert.match(launcher, /mktemp -d .*nexus-desktop-verify/);
  assert.match(launcher, /com\.nexus\.desktop\.verify/);
  assert.match(launcher, /api\/readiness/);
  assert.match(launcher, /scheme-handler\.log/);
  assert.match(stack, /NEXUS_ISOLATED_RUNTIME/);
  assert.match(stack, /com\.nexus\.desktop\.local\.plist/);
  assert.match(plist, /__NEXUS_STATE_DIR__/);
  assert.match(plist, /__NEXUS_LOCAL_PORT__/);
  assert.match(plist, /__NEXUS_LAUNCH_LABEL__/);
  assert.match(nativeRuntime, /NEXUS_STATE_DIR/);
  assert.match(nativeRuntime, /NEXUS_LOCAL_PORT/);
  assert.match(nativeRuntime, /recoveryProcessEnvironment/);
});

test('upgrade requires explicit authority, drains, backs up, verifies readiness, and can roll back', () => {
  const script = fs.readFileSync(path.join(repo, 'mac-app/upgrade-local-runtime.sh'), 'utf8');
  const authority = script.indexOf('NEXUS_UPGRADE_CONFIRMED');
  const drain = script.indexOf("printf 'upgrade drain started");
  const backup = script.indexOf('backup-local-data.sh');
  const build = script.indexOf('run-local-stack.sh');
  const readiness = script.indexOf('/api/readiness');
  const rollback = script.indexOf('rollback()');

  assert.ok(authority >= 0);
  assert.ok(drain > authority);
  assert.ok(backup > drain);
  assert.ok(build > backup);
  assert.ok(readiness > build);
  assert.ok(rollback > backup);
  assert.match(script, /NEXUS_RESTORE_CONFIRMED=YES/);
});

test('source ignores all local runtime roots', () => {
  const ignore = fs.readFileSync(path.join(repo, '.gitignore'), 'utf8');
  assert.match(ignore, /^\.nexus-data\/$/m);
  assert.match(ignore, /^\.nexus-local\/$/m);
  assert.match(ignore, /^worker\/nexus-profile\/$/m);
});

test('worker reconciles local Skyvern orphans before advertising a heartbeat', () => {
  const source = fs.readFileSync(path.join(repo, 'worker/src/index.ts'), 'utf8');
  const main = source.indexOf('async function main()');
  const reconcile = source.indexOf('await reconcileLocalSkyvernOrphans()', main);
  const heartbeat = source.indexOf('startHeartbeat()', main);
  assert.ok(main >= 0);
  assert.ok(reconcile > main);
  assert.ok(heartbeat > reconcile);
});

test('every deterministic final-submit call rechecks the global pause marker', () => {
  const source = fs.readFileSync(path.join(repo, 'worker/src/index.ts'), 'utf8');
  const calls = [...source.matchAll(/await executeSubmissionCommit\(/g)].map((match) => match.index);
  assert.ok(calls.length > 0);
  for (const call of calls) {
    const preceding = source.slice(Math.max(0, call - 350), call);
    assert.match(preceding, /stopIfRuntimePaused\('FINAL_SUBMIT'\)/);
  }
});

test('release packaging is repo-independent, version-pinned, and notarization is fail-closed', () => {
  const script = fs.readFileSync(path.join(repo, 'mac-app/package-release.sh'), 'utf8');
  const runtime = fs.readFileSync(
    path.join(repo, 'mac-app/Sources/NexusDesktop/Services/LocalRuntime.swift'),
    'utf8',
  );

  assert.match(runtime, /\.nexus-packaged-runtime/);
  assert.match(runtime, /Contents\/Resources|resourceURL/);
  assert.doesNotMatch(script, /NexusRepositoryPath/);
  assert.match(script, /DEVELOPER_ID_APPLICATION is required/);
  assert.match(script, /NEXUS_NOTARY_KEYCHAIN_PROFILE is required/);
  assert.match(script, /verify-commit HEAD/);
  assert.match(script, /status --porcelain=v1 --untracked-files=all/);
  assert.match(script, /SOURCE="\$STAGE\/source"/);
  assert.match(script, /BUILD_SHA="assemble-\$SOURCE_HASH"/);
  assert.match(script, /--exclude '\.env\*'/);
  assert.match(script, /cd "\$SOURCE"/);
  assert.doesNotMatch(script, /cd "\$ROOT"[\s\S]{0,500}npm run build/);
  assert.match(script, /notarytool submit/);
  assert.match(script, /stapler validate/);
  assert.match(script, /skyvern-requirements\.lock/);
  assert.match(script, /playwright\/cli\.js" install chromium/);
  assert.match(script, /local runtime or browser profile entered the app bundle/);
});

test('Skyvern offline install keeps entrypoint shebangs at the final venv path', () => {
  const script = fs.readFileSync(path.join(repo, 'mac-app/setup-local-skyvern.sh'), 'utf8');
  assert.match(script, /venv --seed --python "\$PYTHON_BIN" "\$VENV_DIR"/);
  assert.match(script, /"\$VENV_DIR\/bin\/python" -m pip install/);
  assert.doesNotMatch(script, /mv "\$TEMP_VENV" "\$VENV_DIR"/);
  assert.match(script, /PREVIOUS_VENV/);
});

test('Skyvern SQLite bootstrap is pinned, atomic for fresh data, and validation-only for existing data', () => {
  const setup = fs.readFileSync(path.join(repo, 'mac-app/setup-local-skyvern.sh'), 'utf8');
  const adapter = fs.readFileSync(
    path.join(repo, 'mac-app/skyvern-sqlite-bootstrap.py'),
    'utf8',
  );
  const packaging = fs.readFileSync(path.join(repo, 'mac-app/package-release.sh'), 'utf8');

  assert.match(setup, /SQLITE_BOOTSTRAP_ADAPTER/);
  assert.match(setup, /--skyvern-version "\$SKYVERN_VERSION"/);
  assert.ok(
    setup.indexOf('"$VENV_DIR/bin/python" "$SQLITE_BOOTSTRAP_ADAPTER"')
      < setup.indexOf("if ! grep -q '^SKYVERN_API_KEY=.'"),
    'schema validation must run even when an API key already exists',
  );
  assert.match(packaging, /skyvern-sqlite-bootstrap\.py/);
  assert.match(adapter, /"1\.0\.46"/);
  assert.match(adapter, /source_sha256/);
  assert.match(adapter, /os\.link\(temporary, path\)/);
  assert.match(adapter, /if database\.exists\(\):[\s\S]*_validate_current_database/);
  assert.doesNotMatch(adapter, /(?:unlink|replace)\(database/);
});
