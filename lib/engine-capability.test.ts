import assert from 'node:assert/strict';
import test from 'node:test';
import { execSync } from 'node:child_process';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  issueEngineCapability,
  verifyEngineCapability,
  stagehandCapabilityEnabled,
  skyvernCapabilityEnabled,
  stagehandRuntimeEnabled,
  skyvernRuntimeEnabled,
  encodeCapability,
  decodeCapability,
  STAGEHAND_PILOT_VERSION,
  SKYVERN_PILOT_VERSION,
  type EngineCapability,
} from './engine-capability';

function generateKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    private: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    public: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

let originalPrivate: string | undefined;
let originalPublic: string | undefined;

function withKeys(run: () => void) {
  const keys = generateKeys();
  originalPrivate = process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
  originalPublic = process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
  process.env.NEXUS_CAPABILITY_PRIVATE_KEY = keys.private as string;
  process.env.NEXUS_CAPABILITY_PUBLIC_KEY = keys.public as string;
  try {
    run();
  } finally {
    if (originalPrivate === undefined) delete process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
    else process.env.NEXUS_CAPABILITY_PRIVATE_KEY = originalPrivate;
    if (originalPublic === undefined) delete process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
    else process.env.NEXUS_CAPABILITY_PUBLIC_KEY = originalPublic;
  }
}

function baseCapability(overrides: Partial<Omit<EngineCapability, 'signature' | 'jti' | 'issuedAt'>> = {}): Omit<EngineCapability, 'signature' | 'jti' | 'issuedAt'> {
  return {
    userId: 'user-1',
    engine: 'stagehand' as const,
    releaseId: 'release-58',
    policyVersion: STAGEHAND_PILOT_VERSION,
    consentVersion: 'nexus-autonomy-v1',
    taskId: 'task-1',
    attempt: 1,
    cancelEpoch: 0,
    workerId: 'worker-1',
    leaseSnapshot: 'lease-1',
    fenceSnapshot: 'fence-1',
    expiresAt: new Date(Date.now() + 60 * 1000).toISOString(),
    ...overrides,
  };
}

test('valid capability verifies', () => {
  withKeys(() => {
    const cap = issueEngineCapability(baseCapability());
    const result = verifyEngineCapability(cap);
    assert.equal(result.valid, true);
  });
});

test('wrong engine fails verification for stagehand', () => {
  withKeys(() => {
    const cap = issueEngineCapability({ ...baseCapability(), engine: 'skyvern' });
    assert.equal(stagehandCapabilityEnabled(cap), false);
  });
});

test('wrong user or release invalidates signature', () => {
  withKeys(() => {
    const cap = issueEngineCapability(baseCapability());
    cap.userId = 'user-2';
    const result = verifyEngineCapability(cap);
    assert.equal(result.valid, false);
  });
});

test('expired capability is rejected', () => {
  withKeys(() => {
    const cap = issueEngineCapability({
      ...baseCapability(),
      expiresAt: new Date(Date.now() - 1).toISOString(),
    });
    const result = verifyEngineCapability(cap);
    assert.equal(result.valid, false);
    assert.ok((result as { reason: string }).reason.includes('expired'));
  });
});

test('excessively long lifetime is rejected', () => {
  withKeys(() => {
    const cap = issueEngineCapability({
      ...baseCapability(),
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
    });
    const result = verifyEngineCapability(cap);
    assert.equal(result.valid, false);
    assert.ok((result as { reason: string }).reason.includes('lifetime'));
  });
});

test('tampered signature is rejected', () => {
  withKeys(() => {
    const cap = issueEngineCapability(baseCapability());
    cap.signature = 'deadbeef';
    const result = verifyEngineCapability(cap);
    assert.equal(result.valid, false);
  });
});

test('missing required fields is rejected', () => {
  withKeys(() => {
    const cap = issueEngineCapability({ ...baseCapability(), policyVersion: '' });
    const result = verifyEngineCapability(cap);
    assert.equal(result.valid, false);
  });
});

test('context mismatch rejects stale task, attempt, cancel, release, policy, consent', () => {
  withKeys(() => {
    const cap = issueEngineCapability(baseCapability());
    assert.equal(verifyEngineCapability(cap, { taskId: 'task-2' }).valid, false);
    assert.equal(verifyEngineCapability(cap, { attempt: 2 }).valid, false);
    assert.equal(verifyEngineCapability(cap, { cancelEpoch: 1 }).valid, false);
    assert.equal(verifyEngineCapability(cap, { releaseId: 'release-99' }).valid, false);
    assert.equal(verifyEngineCapability(cap, { policyVersion: '2024-1' }).valid, false);
    assert.equal(verifyEngineCapability(cap, { consentVersion: 'nexus-autonomy-v0' }).valid, false);
    assert.equal(verifyEngineCapability(cap, { workerId: 'worker-2' }).valid, false);
    assert.equal(verifyEngineCapability(cap, { leaseSnapshot: 'lease-2' }).valid, false);
    assert.equal(verifyEngineCapability(cap, { fenceSnapshot: 'fence-2' }).valid, false);
    assert.equal(verifyEngineCapability(cap, { userId: 'user-2' }).valid, false);
    assert.equal(verifyEngineCapability(cap, baseCapability()).valid, true);
  });
});

test('env variables alone can never start an engine', () => {
  withKeys(() => {
    process.env.STAGEHAND_ENABLED = 'true';
    assert.equal(stagehandCapabilityEnabled(undefined), false);
    delete process.env.STAGEHAND_ENABLED;
  });
});

test('STAGEHAND_ENABLED is a hard off switch', () => {
  withKeys(() => {
    process.env.STAGEHAND_ENABLED = 'false';
    const cap = issueEngineCapability(baseCapability());
    assert.equal(stagehandCapabilityEnabled(cap), false);
    process.env.STAGEHAND_ENABLED = 'true';
    assert.equal(stagehandCapabilityEnabled(cap), true);
  });
});

test('skyvern capability validates with correct pilot version', () => {
  withKeys(() => {
    process.env.SKYVERN_ENABLED = 'true';
    const cap = issueEngineCapability(baseCapability({ engine: 'skyvern', policyVersion: SKYVERN_PILOT_VERSION }));
    assert.equal(skyvernCapabilityEnabled(cap), true);
    process.env.SKYVERN_ENABLED = 'false';
    assert.equal(skyvernCapabilityEnabled(cap), false);
  });
});

test('encode and decode round-trip preserves verification', () => {
  withKeys(() => {
    const cap = issueEngineCapability(baseCapability());
    const encoded = encodeCapability(cap);
    const decoded = decodeCapability(encoded);
    assert.equal(verifyEngineCapability(decoded).valid, true);
  });
});

test('missing private key throws', () => {
  const savedPrivate = process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
  const savedPublic = process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
  delete process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
  process.env.NEXUS_CAPABILITY_PUBLIC_KEY = savedPublic ?? '';
  try {
    assert.throws(() => issueEngineCapability(baseCapability()), /NEXUS_CAPABILITY_PRIVATE_KEY/);
  } finally {
    if (savedPrivate === undefined) delete process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
    else process.env.NEXUS_CAPABILITY_PRIVATE_KEY = savedPrivate;
    if (savedPublic === undefined) delete process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
    else process.env.NEXUS_CAPABILITY_PUBLIC_KEY = savedPublic;
  }
});

test('missing public key throws on verification', () => {
  withKeys(() => {
    const cap = issueEngineCapability(baseCapability());
    delete process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
    try {
      assert.throws(() => verifyEngineCapability(cap), /NEXUS_CAPABILITY_PUBLIC_KEY/);
    } finally {
      process.env.NEXUS_CAPABILITY_PUBLIC_KEY = 'test-public';
    }
  });
});

test('worker child environment cannot sign a capability', () => {
  withKeys(() => {
    const publicPem = process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
    const modulePath = fileURLToPath(new URL('./engine-capability.ts', import.meta.url));
    const workerScript = `import { issueEngineCapability } from 'file://${modulePath}';
      try {
        issueEngineCapability({
          userId: 'u', engine: 'stagehand', releaseId: 'r', policyVersion: '2025-1',
          consentVersion: 'nexus-autonomy-v1', expiresAt: new Date(Date.now() + 60000).toISOString(),
        });
        console.log('SIGNED');
      } catch (err) {
        console.log(err instanceof Error ? err.message : String(err));
      }
    `;
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'nexus-child-env-'));
    const workerFile = path.join(tmpDir, 'child.mjs');
    writeFileSync(workerFile, workerScript);
    const result = execSync(`node --import tsx "${workerFile}"`, {
      env: {
        ...process.env,
        NEXUS_CAPABILITY_PUBLIC_KEY: publicPem,
        NEXUS_CAPABILITY_PRIVATE_KEY: '',
      },
      encoding: 'utf8',
    });
    assert.ok(!result.includes('SIGNED'), 'worker child should not be able to sign');
    assert.ok(/NEXUS_CAPABILITY_PRIVATE_KEY/.test(result), 'worker child should fail because private key is missing');
  });
});

test('corrupt or missing capability key fails closed', () => {
  const savedPrivate = process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
  const savedPublic = process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
  const savedStagehand = process.env.STAGEHAND_ENABLED;
  const savedSkyvern = process.env.SKYVERN_ENABLED;
  const savedAppUrl = process.env.APP_URL;
  try {
    process.env.STAGEHAND_ENABLED = 'true';
    process.env.SKYVERN_ENABLED = 'true';
    process.env.APP_URL = 'http://127.0.0.1:3210';
    delete process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
    process.env.NEXUS_CAPABILITY_PUBLIC_KEY = 'not-a-valid-pem';
    assert.equal(stagehandRuntimeEnabled(), false);
    assert.equal(skyvernRuntimeEnabled(), false);
    delete process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
    assert.equal(stagehandRuntimeEnabled(), false);
    assert.equal(skyvernRuntimeEnabled(), false);
  } finally {
    if (savedPrivate === undefined) delete process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
    else process.env.NEXUS_CAPABILITY_PRIVATE_KEY = savedPrivate;
    if (savedPublic === undefined) delete process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
    else process.env.NEXUS_CAPABILITY_PUBLIC_KEY = savedPublic;
    if (savedStagehand === undefined) delete process.env.STAGEHAND_ENABLED;
    else process.env.STAGEHAND_ENABLED = savedStagehand;
    if (savedSkyvern === undefined) delete process.env.SKYVERN_ENABLED;
    else process.env.SKYVERN_ENABLED = savedSkyvern;
    if (savedAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = savedAppUrl;
  }
});

test('packaged cold start provisions, reuses and fails closed for capability keys', { skip: process.platform !== 'darwin' }, async () => {
  const savedService = process.env.NEXUS_KEYCHAIN_SERVICE;
  const savedKeychainPath = process.env.NEXUS_KEYCHAIN_PATH;
  const savedPrivate = process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
  const savedPublic = process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
  const savedStagehand = process.env.STAGEHAND_ENABLED;
  const savedAppUrl = process.env.APP_URL;

  const tmpDir = mkdtempSync(path.join(tmpdir(), 'nexus-coldstart-'));
  const keychainPath = path.join(tmpDir, 'test.kc');
  const service = `nexus-coldstart-${Date.now()}`;
  const scriptPath = fileURLToPath(new URL('../mac-app/provision-capability-key.mjs', import.meta.url));

  function runProvision() {
    return execSync(`node "${scriptPath}"`, {
      env: {
        ...process.env,
        NEXUS_KEYCHAIN_SERVICE: service,
        NEXUS_KEYCHAIN_PATH: keychainPath,
        NEXUS_CAPABILITY_PRIVATE_KEY: '',
        NEXUS_CAPABILITY_PUBLIC_KEY: '',
      },
      encoding: 'utf8',
    }).trim();
  }

  function keychainValue(account: string) {
    return execSync(
      `/usr/bin/security find-generic-password -s "${service}" -a "${account}" -w "${keychainPath}"`,
      { encoding: 'utf8' },
    ).trim();
  }

  function deleteKey(account: string) {
    try {
      execSync(
        `/usr/bin/security delete-generic-password -s "${service}" -a "${account}" "${keychainPath}"`,
        { stdio: 'ignore' },
      );
    } catch { /* may already be absent */ }
  }

  try {
    execSync(`/usr/bin/security create-keychain -p "" "${keychainPath}"`, { stdio: 'ignore' });
    execSync(`/usr/bin/security unlock-keychain -p "" "${keychainPath}"`, { stdio: 'ignore' });

    delete process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
    delete process.env.NEXUS_CAPABILITY_PUBLIC_KEY;

    // First start: a fresh key pair is generated and stored in the Keychain.
    const first = runProvision();
    assert.equal(first, 'capability keys provisioned');

    const privateB64 = keychainValue('NEXUS_CAPABILITY_PRIVATE_KEY');
    const publicB64 = keychainValue('NEXUS_CAPABILITY_PUBLIC_KEY');
    const privatePem = Buffer.from(privateB64, 'base64').toString('utf8');
    const publicPem = Buffer.from(publicB64, 'base64').toString('utf8');
    assert.ok(privatePem.startsWith('-----BEGIN PRIVATE KEY-----'));
    assert.ok(publicPem.startsWith('-----BEGIN PUBLIC KEY-----'));

    const derivedPublic = createPublicKey(privatePem).export({ type: 'spki', format: 'pem' });
    assert.equal(derivedPublic, publicPem);

    // Second start: existing keys are reused without generating a new pair.
    const second = runProvision();
    assert.equal(second, 'capability keys already present');

    // If the public key is removed, the script re-derives it from the private key.
    deleteKey('NEXUS_CAPABILITY_PUBLIC_KEY');
    const third = runProvision();
    assert.equal(third, 'capability keys provisioned');
    const publicB64Again = keychainValue('NEXUS_CAPABILITY_PUBLIC_KEY');
    const publicPemAgain = Buffer.from(publicB64Again, 'base64').toString('utf8');
    assert.equal(publicPemAgain, publicPem);

    // With both keys missing from env and Keychain, runtime enablement is fail-closed.
    deleteKey('NEXUS_CAPABILITY_PRIVATE_KEY');
    deleteKey('NEXUS_CAPABILITY_PUBLIC_KEY');
    process.env.STAGEHAND_ENABLED = 'true';
    process.env.APP_URL = 'http://127.0.0.1:3210';
    assert.equal(stagehandRuntimeEnabled(), false);
  } finally {
    if (savedService === undefined) delete process.env.NEXUS_KEYCHAIN_SERVICE;
    else process.env.NEXUS_KEYCHAIN_SERVICE = savedService;
    if (savedKeychainPath === undefined) delete process.env.NEXUS_KEYCHAIN_PATH;
    else process.env.NEXUS_KEYCHAIN_PATH = savedKeychainPath;
    if (savedPrivate === undefined) delete process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
    else process.env.NEXUS_CAPABILITY_PRIVATE_KEY = savedPrivate;
    if (savedPublic === undefined) delete process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
    else process.env.NEXUS_CAPABILITY_PUBLIC_KEY = savedPublic;
    if (savedStagehand === undefined) delete process.env.STAGEHAND_ENABLED;
    else process.env.STAGEHAND_ENABLED = savedStagehand;
    if (savedAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = savedAppUrl;
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
