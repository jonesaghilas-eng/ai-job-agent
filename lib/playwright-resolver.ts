import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export interface PlaywrightBrowserPaths {
  cacheRoot: string;
  revision: number;
  platform: string;
  headlessShell: string;
  chromium: string;
}

const CHROMIUM_NAME = 'chromium-headless-shell';

function getBrowsersJson(): { browsers: { name: string; revision: number }[] } {
  const packageJson = require.resolve('playwright-core/package.json');
  const file = path.join(path.dirname(packageJson), 'browsers.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')) as { browsers: { name: string; revision: number }[] };
}

export function getExpectedChromiumRevision(): number {
  const browser = getBrowsersJson().browsers.find((b) => b.name === CHROMIUM_NAME);
  if (!browser) throw new Error('chromium-headless-shell not found in playwright-core/browsers.json');
  return browser.revision;
}

export function getHostPlatform(): string {
  const platform = os.platform();
  const arch = os.arch();
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : 'mac';
  if (platform === 'linux') {
    if (arch === 'arm64') return 'linux-arm64';
    if (arch === 'arm') return 'linux-arm';
    return 'linux';
  }
  if (platform === 'win32') return 'win64';
  throw new Error(`Unsupported Playwright host platform: ${platform}-${arch}`);
}

function headlessShellFolder(revision: number): string {
  return `chromium_headless_shell-${revision}`;
}

export function getHeadlessShellPath(cacheRoot: string, revision: number, platform: string): string {
  const folder = headlessShellFolder(revision);
  const subdir = `chrome-headless-shell-${platform}`;
  const binary = platform.startsWith('win') ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';
  return path.join(cacheRoot, folder, subdir, binary);
}

export function getChromiumPath(cacheRoot: string, revision: number, platform: string): string {
  const folder = `chromium-${revision}`;
  const subdir = `chrome-${platform}`;
  const binary = platform.startsWith('win') ? 'chrome.exe' : 'Chromium';
  return path.join(cacheRoot, folder, subdir, binary);
}

function getDefaultPlaywrightCache(): string {
  const home = os.homedir();
  const platform = os.platform();
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'ms-playwright');
  if (platform === 'win32') return path.join(home, 'AppData', 'Local', 'ms-playwright');
  return path.join(home, '.cache', 'ms-playwright');
}

function getRepoLocalCache(): string {
  return path.resolve(import.meta.dirname, '..', 'playwright-browsers');
}

function executableExists(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

const CHECKSUM_FILE = '.nexus-browser-checksums.json';

interface BrowserChecksums {
  chromium?: string;
  headlessShell?: string;
}

interface RuntimeManifestPlaywright {
  version: string;
  chromiumRevision: number;
  chromiumVersion: string;
  chromiumExecutable: { path: string; sha256: string };
  headlessShell: { path: string; sha256: string };
  ffmpeg?: { path: string; sha256: string };
}

interface RuntimeManifest {
  formatVersion: number;
  architecture: string;
  playwright: RuntimeManifestPlaywright;
}

function architectureMatchesPlatform(architecture: string, platform: string): boolean {
  const map: Record<string, string[]> = {
    'arm64': ['mac-arm64', 'linux-arm64'],
    'x86_64': ['mac', 'linux', 'win64'],
    'aarch64': ['linux-arm64'],
  };
  const aliases = map[architecture] ?? [];
  return aliases.includes(platform);
}

function readCacheChecksums(cacheRoot: string): BrowserChecksums | null {
  try {
    const file = path.join(cacheRoot, CHECKSUM_FILE);
    return JSON.parse(fs.readFileSync(file, 'utf8')) as BrowserChecksums;
  } catch {
    return null;
  }
}

function packagedRuntimeRoot(): string | null {
  if (process.env.NEXUS_PACKAGED_RUNTIME_ROOT) {
    return path.resolve(process.env.NEXUS_PACKAGED_RUNTIME_ROOT);
  }
  if (!process.execPath) return null;
  // Packaged runtime layout: Contents/Resources/runtime/bin/node
  const binDir = path.dirname(process.execPath);
  return path.resolve(binDir, '..');
}

function manifestIsInsidePackagedRoot(manifestDir: string): boolean {
  const root = packagedRuntimeRoot();
  if (!root) return false;
  if (path.resolve(manifestDir) === path.resolve(root)) return true;
  const rel = path.relative(root, manifestDir);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function findRuntimeManifest(): { manifest: RuntimeManifest; manifestDir: string } | null {
  const packagedRuntime = process.env.NEXUS_DESKTOP_RUNTIME === 'true' || process.env.NEXUS_PACKAGED_RUNTIME === 'true';
  const packagedRoot = packagedRuntime ? packagedRuntimeRoot() : null;
  const candidates: string[] = [];

  if (process.env.NEXUS_RUNTIME_MANIFEST) {
    candidates.push(path.resolve(process.env.NEXUS_RUNTIME_MANIFEST));
  }
  // Packaged runtime: node is at <runtime>/bin/node, manifest is at <runtime>/runtime-manifest.json.
  if (process.execPath) {
    candidates.push(path.resolve(path.dirname(process.execPath), '..', 'runtime-manifest.json'));
  }
  // Standalone server bundle: server.js is at <runtime>/.next-local/standalone/server.js,
  // manifest is at <runtime>/runtime-manifest.json.
  if (process.argv[1]) {
    candidates.push(path.resolve(process.argv[1], '..', '..', 'runtime-manifest.json'));
  }
  // Dev checkout fallback (not built by default, only when package-release runs).
  candidates.push(path.resolve(import.meta.dirname, '..', 'runtime', 'runtime-manifest.json'));
  candidates.push(path.resolve(getRepoLocalCache(), '..', 'runtime', 'runtime-manifest.json'));

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as RuntimeManifest;
      if (manifest.formatVersion !== 2) continue;
      if (!manifest.playwright) continue;
      const manifestDir = path.dirname(file);
      if (packagedRuntime && packagedRoot && !manifestIsInsidePackagedRoot(manifestDir)) continue;
      return { manifest, manifestDir };
    } catch {
      continue;
    }
  }
  return null;
}

function verifyBrowserChecksums(cacheRoot: string, headlessShell: string, chromium: string): boolean {
  const expected = readCacheChecksums(cacheRoot);
  if (!expected) return true; // No cache checksum recorded; only accepted in dev with explicit opt-in handled upstream.

  if (expected.headlessShell && sha256File(headlessShell) !== expected.headlessShell) {
    return false;
  }
  if (expected.chromium && fs.existsSync(chromium) && sha256File(chromium) !== expected.chromium) {
    return false;
  }
  return true;
}

function listCandidateRoots(): string[] {
  const roots = new Set<string>();
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) roots.add(path.normalize(process.env.PLAYWRIGHT_BROWSERS_PATH));
  roots.add(getRepoLocalCache());
  roots.add(getDefaultPlaywrightCache());
  return [...roots].filter((r) => r.length > 0);
}

/**
 * Find an existing Playwright browser cache that contains the expected
 * Chromium headless shell for the current platform.
 *
 * In a packaged runtime a trusted, embedded `runtime-manifest.json` is the
 * source of expected paths, revisions and SHA-256 checksums. The writable
 * browser cache cannot bypass this check because the manifest is part of the
 * release artifact and never written into the cache.
 *
 * In development the manifest may be absent. `NEXUS_ALLOW_UNVERIFIED_BROWSER`
 * must be set explicitly to accept a cache that only has a local
 * `.nexus-browser-checksums.json` file; otherwise the resolver fails closed.
 */
export function findPlaywrightBrowsers(): PlaywrightBrowsersResult | null {
  const expectedRevision = getExpectedChromiumRevision();
  const platform = getHostPlatform();
  const manifestEntry = findRuntimeManifest();
  const packagedRuntime = process.env.NEXUS_DESKTOP_RUNTIME === 'true' || process.env.NEXUS_PACKAGED_RUNTIME === 'true';
  const allowUnverified = process.env.NEXUS_ALLOW_UNVERIFIED_BROWSER === 'true';

  if (manifestEntry) {
    const { manifest, manifestDir } = manifestEntry;
    const pw = manifest.playwright;

    if (pw.chromiumRevision !== expectedRevision) {
      throw new Error(
        `PLAYWRIGHT_REVISION_MISMATCH: runtime manifest expects Chromium revision ${pw.chromiumRevision}, installed Playwright expects ${expectedRevision}`,
      );
    }

    if (!architectureMatchesPlatform(manifest.architecture, platform)) {
      throw new Error(
        `PLAYWRIGHT_PLATFORM_MISMATCH: runtime manifest architecture ${manifest.architecture} does not match host platform ${platform}`,
      );
    }

    const chromium = path.resolve(manifestDir, pw.chromiumExecutable.path);
    const headlessShell = path.resolve(manifestDir, pw.headlessShell.path);

    const insideManifest = (resolved: string) => {
      const rel = path.relative(manifestDir, resolved);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    if (!insideManifest(chromium) || !insideManifest(headlessShell)) {
      throw new Error('PLAYWRIGHT_MANIFEST_PATH_ESCAPE: browser binary path leaves the runtime manifest directory');
    }

    if (!executableExists(chromium)) {
      throw new Error(`PLAYWRIGHT_CHROMIUM_MISSING: ${chromium}`);
    }
    if (!executableExists(headlessShell)) {
      throw new Error(`PLAYWRIGHT_HEADLESS_SHELL_MISSING: ${headlessShell}`);
    }

    if (sha256File(chromium) !== pw.chromiumExecutable.sha256) {
      throw new Error('PLAYWRIGHT_CHROMIUM_CHECKSUM_MISMATCH');
    }
    if (sha256File(headlessShell) !== pw.headlessShell.sha256) {
      throw new Error('PLAYWRIGHT_HEADLESS_SHELL_CHECKSUM_MISMATCH');
    }

    const cacheRoot = path.dirname(path.dirname(path.dirname(headlessShell)));
    return { cacheRoot, revision: expectedRevision, platform, headlessShell, chromium };
  }

  if (packagedRuntime) {
    throw new Error(
      'PLAYWRIGHT_MANIFEST_MISSING: a packaged runtime must ship a runtime-manifest.json with verified browser checksums.',
    );
  }

  if (!allowUnverified) {
    throw new Error(
      'PLAYWRIGHT_MANIFEST_MISSING: dev/test mode requires a runtime-manifest.json or NEXUS_ALLOW_UNVERIFIED_BROWSER=true.',
    );
  }

  // Dev/test fallback: search the writable cache and use a local checksum file.
  const roots = listCandidateRoots();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const headlessShell = getHeadlessShellPath(root, expectedRevision, platform);
    const chromium = getChromiumPath(root, expectedRevision, platform);
    if (executableExists(headlessShell) && verifyBrowserChecksums(root, headlessShell, chromium)) {
      return { cacheRoot: root, revision: expectedRevision, platform, headlessShell, chromium };
    }
  }
  return null;
}

type PlaywrightBrowsersResult = PlaywrightBrowserPaths;

/**
 * Resolve and, if necessary, pin the Playwright browser cache for the current
 * process.  Throws with a setup command if the expected browser is missing.
 * This is meant to run at test bootstrap time, before any `chromium.launch()`
 * call is made.
 */
export function resolvePlaywrightBrowsers(): PlaywrightBrowserPaths {
  const found = findPlaywrightBrowsers();
  if (found) {
    // Pin the cache so that Playwright looks in the same place we found it.
    if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
      process.env.PLAYWRIGHT_BROWSERS_PATH = found.cacheRoot;
    }
    return found;
  }

  const revision = getExpectedChromiumRevision();
  const platform = getHostPlatform();
  const roots = listCandidateRoots();
  const repoLocal = getRepoLocalCache();
  const message = [
    `Playwright chromium-headless-shell revision ${revision} for ${platform} is not installed or its checksum does not match.`,
    `Searched: ${roots.join(', ')}`,
    `Install it with one of the following commands:`,
    `  npm run setup:browser`,
    `  PLAYWRIGHT_BROWSERS_PATH=${repoLocal} npm run setup:browser`,
  ].join('\n');
  throw new Error(message);
}
