import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PRODUCTION_DIR = path.normalize(path.join(os.homedir(), '.nexus-data'));

function realExistingPath(input: string): string {
  // Resolve symlinks for the path itself if it exists, otherwise for the
  // nearest existing parent.  This rejects symlinks that point outside the
  // allowed temp tree or into ~/.nexus-data.
  const normalized = path.normalize(input);
  if (fs.existsSync(normalized)) {
    return path.normalize(fs.realpathSync.native(normalized));
  }
  const nearest = findNearestExistingParent(normalized);
  if (nearest) {
    const realNearest = path.normalize(fs.realpathSync.native(nearest));
    return path.join(realNearest, path.relative(nearest, normalized));
  }
  return normalized;
}

function findNearestExistingParent(input: string): string | null {
  let dir = input;
  while (dir !== path.dirname(dir)) {
    dir = path.dirname(dir);
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

/**
 * Reject any configuration that could mutate the real local desktop database.
 *
 * Requirements for an isolated, disposable test database:
 * - NEXUS_ISOLATED_RUNTIME must be 'true'.
 * - DATABASE_URL must be set explicitly (no fallback to the real DB).
 * - DATABASE_URL must not point into the real .nexus-data directory.
 * - DATABASE_URL must live under NEXUS_ISOLATED_STATE_DIR, which must be a
 *   real directory created with mkdtemp under the native temp directory.
 * - NEXUS_ALLOW_LIVE_DB_TESTS must not be set (isolated tests never opt in to
 *   the production database).
 *
 * Call this at the very top of any script that mutates state, before importing
 * the Prisma singleton or anything that can pull in keychain secrets.
 */
export function assertDisposableTestDatabase(scriptName: string, databaseUrl?: string): void {
  const dbUrl = databaseUrl ?? process.env.DATABASE_URL;

  if (process.env.NEXUS_ISOLATED_RUNTIME !== 'true') {
    throw new Error(`${scriptName}: NEXUS_ISOLATED_RUNTIME=true is required`);
  }
  if (!dbUrl) {
    throw new Error(`${scriptName}: DATABASE_URL must be set explicitly`);
  }
  if (process.env.NEXUS_ALLOW_LIVE_DB_TESTS) {
    throw new Error(`${scriptName}: NEXUS_ALLOW_LIVE_DB_TESTS is not allowed in isolated tests`);
  }

  const databasePath = path.normalize(dbUrl.replace(/^file:/, ''));
  if (!path.isAbsolute(databasePath)) {
    throw new Error(`${scriptName}: DATABASE_URL must be an absolute path`);
  }

  const realDatabasePath = realExistingPath(databasePath);
  const realProductionDir = path.normalize(fs.realpathSync.native(PRODUCTION_DIR));
  if (
    realDatabasePath === path.join(realProductionDir, 'nexus-v3.db') ||
    realDatabasePath.startsWith(realProductionDir + path.sep)
  ) {
    throw new Error(`${scriptName}: DATABASE_URL must not resolve to the real .nexus-data directory`);
  }

  const tmpRoots = [path.normalize(os.tmpdir()), '/tmp', '/private/tmp']
    .map((p) => (fs.existsSync(p) ? path.normalize(fs.realpathSync.native(p)) : p))
    .filter((p, i, arr) => arr.indexOf(p) === i);

  const isolatedBase = process.env.NEXUS_ISOLATED_STATE_DIR;
  if (!isolatedBase) {
    throw new Error(`${scriptName}: NEXUS_ISOLATED_STATE_DIR must be set and point to an mkdtemp-created directory`);
  }
  if (!fs.existsSync(isolatedBase)) {
    throw new Error(`${scriptName}: NEXUS_ISOLATED_STATE_DIR does not exist`);
  }

  const realIsolatedBase = path.normalize(fs.realpathSync.native(isolatedBase));
  const realIsolatedParent = path.normalize(fs.realpathSync.native(path.dirname(realIsolatedBase)));

  if (!tmpRoots.some((root) => realIsolatedParent === root)) {
    throw new Error(`${scriptName}: NEXUS_ISOLATED_STATE_DIR must be under a real temp directory (${tmpRoots.join(', ')}), got ${realIsolatedParent}`);
  }

  const baseName = path.basename(realIsolatedBase);
  if (!/^nexus-isolated[-.]/.test(baseName)) {
    throw new Error(`${scriptName}: NEXUS_ISOLATED_STATE_DIR must use an mkdtemp-style nexus-isolated prefix, got ${baseName}`);
  }

  const stat = fs.lstatSync(realIsolatedBase);
  if (stat.isSymbolicLink()) {
    throw new Error(`${scriptName}: NEXUS_ISOLATED_STATE_DIR must not be a symbolic link`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${scriptName}: NEXUS_ISOLATED_STATE_DIR must be a directory`);
  }

  if (!realDatabasePath.startsWith(realIsolatedBase + path.sep)) {
    throw new Error(`${scriptName}: DATABASE_URL must be inside the real NEXUS_ISOLATED_STATE_DIR ${realIsolatedBase}`);
  }

  const realDbParent = path.dirname(realDatabasePath);
  if (!fs.existsSync(realDbParent)) {
    // For a new database, the parent must resolve inside the isolated state dir.
    if (!realDbParent.startsWith(realIsolatedBase + path.sep) && realDbParent !== realIsolatedBase) {
      throw new Error(`${scriptName}: DATABASE_URL parent resolves outside the isolated state dir`);
    }
  }
}

/**
 * Reject a real (non-example) user email.  Isolated tests and mutation scripts
 * must only operate on synthetic example.com profiles.
 */
export function assertExampleUser(email: string, scriptName: string): void {
  if (!email.endsWith('@example.com')) {
    throw new Error(`${scriptName}: target email must be an example.com test profile`);
  }
}
