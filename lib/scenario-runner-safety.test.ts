import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertDisposableTestDatabase, assertExampleUser } from './scenario-runner-safety';

const repo = path.resolve(import.meta.dirname, '..');

function fileSource(...parts: string[]): string {
  return fs.readFileSync(path.join(repo, ...parts), 'utf8');
}

function assertScriptGuards(filename: string, scriptName: string, opts?: { requireTenant?: boolean; allowedLibrary?: string }) {
  const source = fileSource('scripts', filename);
  const guard = source.indexOf("assertDisposableTestDatabase(");
  const allowed = opts?.allowedLibrary ? `|${opts.allowedLibrary.replace(/\//g, '\\/')}` : '';
  const dynamicDb = new RegExp(`await\\s+import\\([\\'\\"](?:\\.\\.\\/|\\.\\.\\.\\/)?lib\\/(?:db${allowed})[\\'\\"]\\)`).test(source);
  const dynamicTenant = new RegExp(`await\\s+import\\([\\'\\"](?:\\.\\.\\/|\\.\\.\\.\\/)?lib\\/(?:tenant${allowed})[\\'\\"]\\)`).test(source);
  const staticPrisma = /^import\s+\{[^}]*\bprisma\b[^}]*\}\s+from\s+['"](?:\.\.\/|\.\.\.\/)?lib\/db['"]/m.test(source);
  const staticTenant = /^import\s+\{[^}]*\b(?:runAsOperator|runWithTenant)\b[^}]*\}\s+from\s+['"](?:\.\.\/|\.\.\.\/)?lib\/tenant['"]/m.test(source);
  const staticKeychain = /^import\s+.*\bkeychain\b.*\s+from\s+['"]/m.test(source);

  assert.ok(guard >= 0, `${scriptName}: must call assertDisposableTestDatabase`);
  assert.ok(dynamicDb, `${scriptName}: must import Prisma dynamically`);
  if (opts?.requireTenant !== false) {
    assert.ok(dynamicTenant, `${scriptName}: must import tenant dynamically`);
  }
  assert.ok(!staticPrisma, `${scriptName}: must not static-import Prisma`);
  assert.ok(!staticTenant, `${scriptName}: must not static-import tenant helpers`);
  if (filename !== 'seed-isolated.ts') {
    assert.ok(!staticKeychain, `${scriptName}: must not static-import keychain`);
  }
}

test('scenario runner guards its database target before importing the Prisma singleton', () => {
  const source = fileSource('scripts', 'run-scenarios.ts');
  assert.ok(source.indexOf("assertDisposableTestDatabase('run-scenarios', DB_URL)") >= 0);
  assert.doesNotMatch(source, /requireLiveDatabaseTestOptIn/);
  assert.doesNotMatch(source, /NEXUS_ALLOW_LIVE_DB_TESTS/);
  assert.doesNotMatch(source, /\bpkill\b/, 'scenario cleanup must not kill an unrelated desktop worker');
  assert.match(source, /process\.kill\(pid, 'SIGTERM'\)/);
  assert.match(source, /process\.kill\(pid, 'SIGKILL'\)/);
  assertScriptGuards('run-scenarios.ts', 'run-scenarios');
});

for (const [filename, scriptName, opts] of [
  ['cleanup-test.ts', 'cleanup-test', undefined],
  ['test-budget-killswitch.ts', 'test-budget-killswitch', undefined],
  ['set-test-autonomous.mjs', 'set-test-autonomous', undefined],
  ['set-autonomous.mjs', 'set-autonomous', undefined],
  ['enable-auto-submit.mjs', 'enable-auto-submit', undefined],
  ['seed-isolated.ts', 'seed-isolated', undefined],
  ['reconcile-budget.ts', 'reconcile-budget', { requireTenant: false, allowedLibrary: 'budget-reconciliation' } as const],
] as const) {
  test(`${scriptName} guards its database target before importing Prisma`, () => {
    assertScriptGuards(filename, scriptName, opts);
  });
}

test('seed-isolated only touches keychain in non-isolated mode', () => {
  const source = fileSource('scripts', 'seed-isolated.ts');
  assert.match(source, /process\.env\.NEXUS_ISOLATED_RUNTIME !== 'true'/);
  assert.match(source, /await\s+import\(['"].*keychain['"]\)/);
});

test('set-test-autonomous, set-autonomous and enable-auto-submit only target example.com users', () => {
  for (const file of ['set-test-autonomous.mjs', 'set-autonomous.mjs', 'enable-auto-submit.mjs']) {
    const source = fileSource('scripts', file);
    assert.match(source, /assertExampleUser\(/);
  }
});

test('assertDisposableTestDatabase requires isolated runtime and a disposable test DB', () => {
  const productionDb = `file:${path.join(os.homedir(), '.nexus-data', 'nexus-v3.db')}`;

  assert.throws(() => assertDisposableTestDatabase('test', productionDb), /NEXUS_ISOLATED_RUNTIME/);

  process.env.NEXUS_ISOLATED_RUNTIME = 'true';
  assert.throws(() => assertDisposableTestDatabase('test'), /DATABASE_URL must be set/);
  assert.throws(() => assertDisposableTestDatabase('test', productionDb), /must not resolve to the real \.nexus-data/);

  const descendant = `file:${path.join(os.homedir(), '.nexus-data', 'child', 'nexus-v3.db')}`;
  assert.throws(() => assertDisposableTestDatabase('test', descendant), /must not resolve to the real \.nexus-data/);

  process.env.NEXUS_ALLOW_LIVE_DB_TESTS = '1';
  assert.throws(() => assertDisposableTestDatabase('test', productionDb), /NEXUS_ALLOW_LIVE_DB_TESTS is not allowed/);
  delete process.env.NEXUS_ALLOW_LIVE_DB_TESTS;

  delete process.env.NEXUS_ISOLATED_RUNTIME;
});

test('assertDisposableTestDatabase enforces NEXUS_ISOLATED_STATE_DIR and rejects out-of-tree DBs', () => {
  const isolatedBase = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-isolated-'));
  const dbPath = path.join(isolatedBase, 'nexus-v3.db');

  try {
    process.env.NEXUS_ISOLATED_RUNTIME = 'true';

    // A DB under a temp directory without a state dir still needs the state env.
    assert.throws(
      () => assertDisposableTestDatabase('subprocess', `file:${dbPath}`),
      /NEXUS_ISOLATED_STATE_DIR/,
    );

    // With the state dir set, the isolated DB is accepted.
    process.env.NEXUS_ISOLATED_STATE_DIR = isolatedBase;
    assert.doesNotThrow(() => assertDisposableTestDatabase('subprocess', `file:${dbPath}`));
    delete process.env.NEXUS_ISOLATED_STATE_DIR;

    // A DB outside the isolated state dir is rejected.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-other-'));
    try {
      const outsideDb = `file:${path.join(outside, 'nexus-v3.db')}`;
      process.env.NEXUS_ISOLATED_STATE_DIR = isolatedBase;
      assert.throws(
        () => assertDisposableTestDatabase('subprocess', outsideDb),
        /inside the real NEXUS_ISOLATED_STATE_DIR/,
      );
      delete process.env.NEXUS_ISOLATED_STATE_DIR;
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }

    // A symlink to the production DB inside the isolated dir is rejected.
    const productionDb = path.join(os.homedir(), '.nexus-data', 'nexus-v3.db');
    const linkPath = path.join(isolatedBase, 'link.db');
    fs.symlinkSync(productionDb, linkPath);
    process.env.NEXUS_ISOLATED_STATE_DIR = isolatedBase;
    assert.throws(
      () => assertDisposableTestDatabase('subprocess', `file:${linkPath}`),
      /must not resolve to the real \.nexus-data/,
    );
    fs.unlinkSync(linkPath);

    delete process.env.NEXUS_ISOLATED_RUNTIME;
    delete process.env.NEXUS_ISOLATED_STATE_DIR;
  } finally {
    fs.rmSync(isolatedBase, { recursive: true, force: true });
  }
});

test('assertExampleUser restricts scripts to example.com profiles', () => {
  assert.doesNotThrow(() => assertExampleUser('test@example.com', 'test'));
  assert.throws(() => assertExampleUser('user@gmail.com', 'test'), /example\.com/);
});

test('seed-isolated, set-autonomous, enable-auto-submit, set-test-autonomous, cleanup-test and reconcile-budget call the disposable-DB guard', () => {
  for (const script of ['seed-isolated.ts', 'set-autonomous.mjs', 'enable-auto-submit.mjs', 'set-test-autonomous.mjs', 'cleanup-test.ts', 'reconcile-budget.ts']) {
    const source = fileSource('scripts', script);
    assert.match(source, /assertDisposableTestDatabase\(/, `${script} must guard the database target`);
  }
});

test('reconcile-budget requires explicit per-reservation operator confirmation', () => {
  const source = fileSource('scripts', 'reconcile-budget.ts');
  assert.match(source, /--reservation-id/);
  assert.match(source, /--confirm-plan/);
  assert.match(source, /--yes/);
  assert.match(source, /dryRun|Dry run/);
});
