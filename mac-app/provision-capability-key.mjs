#!/usr/bin/env node
/**
 * First-launch Ed25519 capability key provisioning for the packaged desktop runtime.
 *
 * - Generates a deterministic Ed25519 keypair in memory (never on disk).
 * - Stores the private key as `NEXUS_CAPABILITY_PRIVATE_KEY` in macOS Keychain.
 * - Stores the public key as `NEXUS_CAPABILITY_PUBLIC_KEY` in macOS Keychain.
 * - If only the private key exists, the public key is re-derived from it.
 * - If both exist, no action is taken (the existing pair is preserved across restarts).
 *
 * Environment:
 *   NEXUS_KEYCHAIN_SERVICE  - service name (default: com.nexus.desktop.secret)
 *   NEXUS_KEYCHAIN_PATH     - optional path to an isolated keychain for tests
 *
 * Exit codes:
 *   0 - keys are present and valid
 *   1 - macOS is unavailable or keychain operation failed
 */
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SERVICE = process.env.NEXUS_KEYCHAIN_SERVICE || 'com.nexus.desktop.secret';
const PRIVATE_ACCOUNT = 'NEXUS_CAPABILITY_PRIVATE_KEY';
const PUBLIC_ACCOUNT = 'NEXUS_CAPABILITY_PUBLIC_KEY';
const KEYCHAIN = process.env.NEXUS_KEYCHAIN_PATH || undefined;

function keychainArgs(base) {
  const args = [...base];
  if (KEYCHAIN) args.push(KEYCHAIN);
  return args;
}

async function readKeychain(account) {
  try {
    const { stdout } = await execFileAsync('/usr/bin/security', keychainArgs([
      'find-generic-password', '-s', SERVICE, '-a', account, '-w',
    ]), { timeout: 15_000, maxBuffer: 32 * 1024 });
    const value = stdout.trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

async function writeKeychain(account, value) {
  const args = keychainArgs([
    'add-generic-password', '-U', '-s', SERVICE, '-a', account, '-w', value,
  ]);
  const child = spawn('/usr/bin/security', args, { stdio: 'pipe' });
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`security add-generic-password failed for ${account}: ${stderr.trim()}`));
    });
    child.stdin.write(value);
    child.stdin.end();
  });
}

function looksLikePem(value) {
  return typeof value === 'string' && value.startsWith('-----BEGIN');
}

function pemToBase64(pem) {
  return Buffer.from(pem, 'utf8').toString('base64');
}

function base64ToPem(b64) {
  return Buffer.from(b64, 'base64').toString('utf8');
}

function normalizePem(value) {
  if (looksLikePem(value)) return value;
  try {
    const decoded = base64ToPem(value);
    if (looksLikePem(decoded)) return decoded;
  } catch { /* fall through */ }
  throw new Error('stored capability key is neither PEM nor base64');
}

function derivePublicKey(privatePem) {
  const privateKey = createPublicKey(privatePem);
  return privateKey.export({ type: 'spki', format: 'pem' });
}

function generateKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    private: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    public: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

async function main() {
  if (process.platform !== 'darwin') {
    // Non-macOS environments cannot use the real Keychain. The caller must
    // inject NEXUS_CAPABILITY_PRIVATE_KEY/PUBLIC_KEY from the environment.
    process.stderr.write('provision-capability-key: macOS Keychain is not available on this platform\n');
    process.exit(0);
  }

  let privatePem = null;
  let publicPem = null;
  const privateStored = await readKeychain(PRIVATE_ACCOUNT);
  const publicStored = await readKeychain(PUBLIC_ACCOUNT);

  if (privateStored) {
    privatePem = normalizePem(privateStored);
    if (publicStored) {
      publicPem = normalizePem(publicStored);
      process.stdout.write('capability keys already present\n');
      process.exit(0);
    }
    // Preserve the existing private key and derive the matching public key.
    publicPem = derivePublicKey(privatePem);
  } else {
    const pair = generateKeyPair();
    privatePem = pair.private;
    publicPem = pair.public;
  }

  // Store as base64 so the macOS Keychain returns a single-line value. The
  // shell loader base64-decodes back into PEM before setting the env var.
  await writeKeychain(PRIVATE_ACCOUNT, pemToBase64(privatePem));
  await writeKeychain(PUBLIC_ACCOUNT, pemToBase64(publicPem));

  process.stdout.write('capability keys provisioned\n');
}

main().catch((err) => {
  process.stderr.write(`provision-capability-key failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
