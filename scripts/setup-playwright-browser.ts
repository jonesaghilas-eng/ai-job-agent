import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  findPlaywrightBrowsers,
  getExpectedChromiumRevision,
  getHeadlessShellPath,
  getHostPlatform,
} from '../lib/playwright-resolver.js';

const repoRoot = path.resolve(import.meta.dirname, '..');
const repoLocalCache = path.join(repoRoot, 'playwright-browsers');
const cacheRoot = process.env.PLAYWRIGHT_BROWSERS_PATH
  ? path.resolve(process.env.PLAYWRIGHT_BROWSERS_PATH)
  : repoLocalCache;

fs.mkdirSync(cacheRoot, { recursive: true });

const cli = path.join(repoRoot, 'node_modules', 'playwright-core', 'cli.js');
if (!fs.existsSync(cli)) {
  throw new Error(`Playwright CLI not found at ${cli}`);
}

const revision = getExpectedChromiumRevision();
const platform = getHostPlatform();

console.log(`Setting up Playwright browsers (revision ${revision}, platform ${platform})`);
console.log(`Cache root: ${cacheRoot}`);

const browsers = ['chromium', 'chromium-headless-shell'];
const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: cacheRoot };

execSync(`node "${cli}" install ${browsers.join(' ')}`, {
  stdio: 'inherit',
  env,
});

const expectedHeadlessShell = getHeadlessShellPath(cacheRoot, revision, platform);
if (!fs.existsSync(expectedHeadlessShell)) {
  throw new Error(
    `Headless shell was not installed at the expected location: ${expectedHeadlessShell}`,
  );
}

const after = findPlaywrightBrowsers();
if (!after) {
  throw new Error(
    `Playwright browser setup completed but the resolver could not find revision ${revision} in ${cacheRoot}.`,
  );
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

const checksums = {
  headlessShell: sha256File(after.headlessShell),
  chromium: fs.existsSync(after.chromium) ? sha256File(after.chromium) : undefined,
};
fs.writeFileSync(
  path.join(after.cacheRoot, '.nexus-browser-checksums.json'),
  JSON.stringify(checksums, null, 2),
);

console.log(`\nPlaywright browsers are ready in ${after.cacheRoot}`);
console.log(`  headless shell: ${after.headlessShell}`);
