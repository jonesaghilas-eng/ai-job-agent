import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function macKeychainAvailable(): boolean {
  return process.platform === 'darwin' && (process.env.NEXUS_DESKTOP_RUNTIME === 'true' || process.env.NEXUS_LOCAL_MODE === 'true');
}

export async function readKeychainSecret(service: string, account: string): Promise<string | null> {
  if (!macKeychainAvailable()) return null;
  try {
    const { stdout } = await execFileAsync('/usr/bin/security', [
      'find-generic-password', '-s', service, '-a', account, '-w',
    ], { timeout: 10_000, maxBuffer: 64 * 1024 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function writeKeychainSecret(service: string, account: string, value: string): Promise<void> {
  if (!macKeychainAvailable()) throw new Error('MACOS_KEYCHAIN_UNAVAILABLE');
  await execFileAsync('/usr/bin/security', [
    'add-generic-password', '-U', '-s', service, '-a', account, '-w', value,
  ], { timeout: 10_000, maxBuffer: 64 * 1024 });
}

export async function deleteKeychainSecret(service: string, account: string): Promise<void> {
  if (!macKeychainAvailable()) throw new Error('MACOS_KEYCHAIN_UNAVAILABLE');
  try {
    await execFileAsync('/usr/bin/security', [
      'delete-generic-password', '-s', service, '-a', account,
    ], { timeout: 10_000, maxBuffer: 64 * 1024 });
  } catch {
    // Deleting an already absent credential is idempotent.
  }
}
