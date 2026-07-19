import fs from 'fs/promises';
import path from 'path';

async function walk(dir) {
  const files = await fs.readdir(dir);
  let allFiles = [];
  for (const f of files) {
    if (f === 'node_modules' || f === '.next' || f === '.git' || f === 'build' || f === 'out' || f === 'nexus-profile') continue;
    const p = path.join(dir, f);
    try {
      const stat = await fs.stat(p);
      if (stat.isDirectory()) {
        allFiles = allFiles.concat(await walk(p));
      } else {
        if (f.endsWith('.ts') || f.endsWith('.sh') || f.endsWith('.plist') || f.endsWith('.md')) {
          allFiles.push(p);
        }
      }
    } catch(_e) { void _e; }
  }
  return allFiles;
}

const files = await walk(process.cwd());
let changed = 0;
for (const file of files) {
  let content = await fs.readFile(file, 'utf8');
  let newContent = content.replace(/\.nexus-local/g, '.nexus-data');
  // Replace process.cwd() or process.env.REPO_ROOT + .nexus-data with os.homedir()
  newContent = newContent.replace(/process\.cwd\(\),\s*'\.nexus-data'/g, "require('os').homedir(), '.nexus-data'");
  newContent = newContent.replace(/path\.join\(repo,\s*'\.nexus-data'\)/g, "path.join(require('os').homedir(), '.nexus-data')");
  newContent = newContent.replace(/path\.join\(REPO_ROOT,\s*'\.nexus-data'\)/g, "path.join(require('os').homedir(), '.nexus-data')");
  newContent = newContent.replace(/`file:\$\{process\.cwd\(\)\}\/\.nexus-data/g, "`file:${require('os').homedir()}/.nexus-data");
  newContent = newContent.replace(/`file:\$\{REPO_ROOT\}\/\.nexus-data/g, "`file:${require('os').homedir()}/.nexus-data");
  newContent = newContent.replace(/\$REPO\/\.nexus-data/g, "$HOME/.nexus-data");
  newContent = newContent.replace(/__NEXUS_REPO__\/\.nexus-data/g, "~/.nexus-data");
  
  if (content !== newContent) {
    await fs.writeFile(file, newContent);
    console.log('Updated', file);
    changed++;
  }
}
console.log('Updated ' + changed + ' files.');
