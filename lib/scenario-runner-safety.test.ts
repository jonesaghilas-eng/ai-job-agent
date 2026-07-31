import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repo = path.resolve(import.meta.dirname, '..');

test('scenario runner guards its database target before importing the Prisma singleton', () => {
  const source = fs.readFileSync(path.join(repo, 'scripts/run-scenarios.ts'), 'utf8');
  const guard = source.indexOf("requireLiveDatabaseTestOptIn('run-scenarios', DB_URL)");
  const dynamicDbImport = source.indexOf("await import('../lib/db')");

  assert.ok(guard >= 0, 'scenario runner must require explicit live-DB opt-in');
  assert.ok(dynamicDbImport > guard, 'the database must load only after the opt-in guard');
  assert.match(source, /const DB_URL = process\.env\.DATABASE_URL \?\? `file:\$\{os\.homedir\(\)\}\/\.nexus-data\/nexus-v3\.db`/);
  assert.doesNotMatch(source, /^import\s+\{\s*prisma\s*\}\s+from\s+['"]\.\.\/lib\/db['"]/m);
  assert.doesNotMatch(source, /\bpkill\b/, 'scenario cleanup must not kill an unrelated desktop worker');
  assert.match(source, /process\.kill\(pid, 'SIGTERM'\)/);
  assert.match(source, /process\.kill\(pid, 'SIGKILL'\)/);
});

test('live cleanup script guards its database target before loading tenant state', () => {
  const source = fs.readFileSync(path.join(repo, 'scripts/cleanup-test.ts'), 'utf8');
  const guard = source.indexOf("requireLiveDatabaseTestOptIn('cleanup-test', DB_URL)");
  const dynamicDbImport = source.indexOf("await import('../lib/db')");

  assert.ok(guard >= 0);
  assert.ok(dynamicDbImport > guard);
  assert.doesNotMatch(source, /^import\s+\{\s*prisma\s*\}\s+from\s+['"]\.\.\/lib\/db['"]/m);
  assert.doesNotMatch(source, /^import\s+\{\s*runWithTenant\s*\}\s+from\s+['"]\.\.\/lib\/tenant['"]/m);
});

for (const [filename, scriptName] of [
  ['test-confirm-submit.ts', 'test-confirm-submit'],
  ['test-budget-killswitch.ts', 'test-budget-killswitch'],
] as const) {
  test(`${scriptName} guards its database target before importing Prisma`, () => {
    const source = fs.readFileSync(path.join(repo, 'scripts', filename), 'utf8');
    const guard = source.indexOf(`requireLiveDatabaseTestOptIn('${scriptName}', DB_URL)`);
    const dynamicDbImport = source.indexOf("await import('../lib/db')");

    assert.ok(guard >= 0);
    assert.ok(dynamicDbImport > guard);
    assert.doesNotMatch(source, /^import\s+\{\s*prisma\s*\}\s+from\s+['"]\.\.\/lib\/db['"]/m);
  });
}

test('confirm-submit cleanup is bound to its spawned worker PID', () => {
  const source = fs.readFileSync(path.join(repo, 'scripts/test-confirm-submit.ts'), 'utf8');
  assert.doesNotMatch(source, /\bpkill\b/);
  assert.match(source, /process\.kill\(pid, 'SIGTERM'\)/);
  assert.match(source, /process\.kill\(pid, 'SIGKILL'\)/);
});
