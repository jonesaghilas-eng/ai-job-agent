// Hash every regular file and symbolic link below a runtime root in the exact
// canonical format used by the release manifest. Keeping this in one process
// avoids spawning one `shasum` executable per packaged dependency file, which
// made a normal Chromium bundle exceed the packaging watchdog.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function usage() {
  process.stderr.write('usage: runtime-tree-hash.js <runtime-root>\n');
  process.exit(64);
}

function collect(root, relative = '', entries = []) {
  for (const item of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const next = relative ? `${relative}/${item.name}` : item.name;
    const absolute = path.join(root, next);
    const stat = fs.lstatSync(absolute);
    if (stat.isDirectory()) collect(root, next, entries);
    else if (stat.isFile() || stat.isSymbolicLink()) entries.push({ relative: next, absolute, symlink: stat.isSymbolicLink() });
  }
  return entries;
}

async function hashFile(filename) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filename);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', resolve);
  });
  return hash.digest('hex');
}

async function main() {
  const rawRoot = process.argv[2];
  if (!rawRoot) usage();
  const root = fs.realpathSync(rawRoot);
  const outer = crypto.createHash('sha256');
  // Runtime paths are normalized package paths; direct code-unit comparison is
  // deterministic and matches the release shell's LC_ALL=C ordering for them.
  const entries = collect(root).sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
  for (const entry of entries) {
    if (entry.symlink) {
      outer.update(`L:${entry.relative}:${fs.readlinkSync(entry.absolute)}\n`);
      continue;
    }
    outer.update(`F:${entry.relative}:`);
    outer.update(await hashFile(entry.absolute));
    outer.update('\n');
  }
  process.stdout.write(`${outer.digest('hex')}\n`);
}

void main().catch((error) => {
  process.stderr.write(`runtime tree hash failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
