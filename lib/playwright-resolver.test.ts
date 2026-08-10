import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  findPlaywrightBrowsers,
  getExpectedChromiumRevision,
  getHeadlessShellPath,
  getHostPlatform,
} from './playwright-resolver';

const platform = getHostPlatform();
const revision = getExpectedChromiumRevision();

function writeManifest(manifestDir: string, overrides: Record<string, unknown>) {
  const manifest = {
    formatVersion: 2,
    architecture: 'arm64',
    playwright: {
      version: '1.52.0',
      chromiumRevision: revision,
      chromiumVersion: '135.0.7049.28',
      chromiumExecutable: {
        path: 'chromium-135/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
        sha256: '0000000000000000000000000000000000000000000000000000000000000000',
      },
      headlessShell: {
        path: 'chromium_headless_shell-135/chrome-headless-shell-mac-arm64/chrome-headless-shell',
        sha256: '0000000000000000000000000000000000000000000000000000000000000000',
      },
    },
    ...overrides,
  };
  fs.writeFileSync(path.join(manifestDir, 'runtime-manifest.json'), JSON.stringify(manifest));
}

function makeExecutable(filePath: string, content: Buffer) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  fs.chmodSync(filePath, 0o755);
}

test('dev mode with NEXUS_ALLOW_UNVERIFIED_BROWSER accepts a cache with no manifest', () => {
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-browser-'));
  const headlessShell = getHeadlessShellPath(cacheRoot, revision, platform);
  try {
    makeExecutable(headlessShell, Buffer.from('mock headless shell'));
    process.env.PLAYWRIGHT_BROWSERS_PATH = cacheRoot;
    process.env.NEXUS_ALLOW_UNVERIFIED_BROWSER = 'true';
    delete process.env.NEXUS_RUNTIME_MANIFEST;
    delete process.env.NEXUS_DESKTOP_RUNTIME;
    const found = findPlaywrightBrowsers();
    assert.ok(found, 'should find the mock browser cache');
    assert.equal(found.cacheRoot, cacheRoot);
  } finally {
    delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    delete process.env.NEXUS_ALLOW_UNVERIFIED_BROWSER;
    fs.rmSync(cacheRoot, { recursive: true, force: true });
  }
});

test('packaged runtime rejects a missing manifest', () => {
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-browser-'));
  try {
    process.env.NEXUS_DESKTOP_RUNTIME = 'true';
    process.env.PLAYWRIGHT_BROWSERS_PATH = cacheRoot;
    delete process.env.NEXUS_ALLOW_UNVERIFIED_BROWSER;
    assert.throws(() => findPlaywrightBrowsers(), /PLAYWRIGHT_MANIFEST_MISSING/);
  } finally {
    delete process.env.NEXUS_DESKTOP_RUNTIME;
    delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    fs.rmSync(cacheRoot, { recursive: true, force: true });
  }
});

test('packaged runtime rejects a tampered headless shell', () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-runtime-'));
  const chromiumDir = path.join(runtimeDir, 'chromium-135', 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS');
  const headlessDir = path.join(runtimeDir, 'chromium_headless_shell-135', 'chrome-headless-shell-mac-arm64');
  const chromiumBin = path.join(chromiumDir, 'Chromium');
  const headlessBin = path.join(headlessDir, 'chrome-headless-shell');
  try {
    makeExecutable(chromiumBin, Buffer.from('real chromium'));
    makeExecutable(headlessBin, Buffer.from('real headless shell'));
    const headlessSha = createHash('sha256').update(fs.readFileSync(headlessBin)).digest('hex');
    const chromiumSha = createHash('sha256').update(fs.readFileSync(chromiumBin)).digest('hex');

    writeManifest(runtimeDir, {
      architecture: 'arm64',
      playwright: {
        chromiumRevision: revision,
        chromiumExecutable: {
          path: path.relative(runtimeDir, chromiumBin),
          sha256: chromiumSha,
        },
        headlessShell: {
          path: path.relative(runtimeDir, headlessBin),
          sha256: headlessSha,
        },
      },
    });

    process.env.NEXUS_RUNTIME_MANIFEST = path.join(runtimeDir, 'runtime-manifest.json');
    process.env.NEXUS_DESKTOP_RUNTIME = 'true';
    process.env.NEXUS_PACKAGED_RUNTIME_ROOT = runtimeDir;
    process.env.PLAYWRIGHT_BROWSERS_PATH = runtimeDir;

    const found = findPlaywrightBrowsers();
    assert.ok(found);
    assert.equal(found.cacheRoot, runtimeDir);

    // Tamper the binary and re-check.
    fs.writeFileSync(headlessBin, Buffer.from('tampered headless shell'));
    fs.chmodSync(headlessBin, 0o755);
    assert.throws(() => findPlaywrightBrowsers(), /PLAYWRIGHT_HEADLESS_SHELL_CHECKSUM_MISMATCH/);
  } finally {
    delete process.env.NEXUS_RUNTIME_MANIFEST;
    delete process.env.NEXUS_DESKTOP_RUNTIME;
    delete process.env.NEXUS_PACKAGED_RUNTIME_ROOT;
    delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test('packaged runtime rejects a wrong revision', () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-runtime-'));
  try {
    writeManifest(runtimeDir, { playwright: { chromiumRevision: 999999 } });
    process.env.NEXUS_RUNTIME_MANIFEST = path.join(runtimeDir, 'runtime-manifest.json');
    process.env.NEXUS_PACKAGED_RUNTIME_ROOT = runtimeDir;
    process.env.NEXUS_DESKTOP_RUNTIME = 'true';
    assert.throws(() => findPlaywrightBrowsers(), /PLAYWRIGHT_REVISION_MISMATCH/);
  } finally {
    delete process.env.NEXUS_RUNTIME_MANIFEST;
    delete process.env.NEXUS_PACKAGED_RUNTIME_ROOT;
    delete process.env.NEXUS_DESKTOP_RUNTIME;
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test('packaged runtime rejects a wrong platform architecture', () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-runtime-'));
  try {
    writeManifest(runtimeDir, { architecture: 'x86_64' });
    process.env.NEXUS_RUNTIME_MANIFEST = path.join(runtimeDir, 'runtime-manifest.json');
    process.env.NEXUS_PACKAGED_RUNTIME_ROOT = runtimeDir;
    process.env.NEXUS_DESKTOP_RUNTIME = 'true';
    assert.throws(() => findPlaywrightBrowsers(), /PLAYWRIGHT_PLATFORM_MISMATCH/);
  } finally {
    delete process.env.NEXUS_RUNTIME_MANIFEST;
    delete process.env.NEXUS_PACKAGED_RUNTIME_ROOT;
    delete process.env.NEXUS_DESKTOP_RUNTIME;
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});
