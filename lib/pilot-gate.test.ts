import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { issueEngineCapability, type EngineCapability } from './engine-capability';
import { stagehandPilotEnabled, skyvernPilotEnabled, STAGEHAND_PILOT_VERSION, SKYVERN_PILOT_VERSION } from './pilot-gate';

let originalPrivate: string | undefined;
let originalPublic: string | undefined;

function withKeys(run: () => void) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  originalPrivate = process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
  originalPublic = process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
  process.env.NEXUS_CAPABILITY_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  process.env.NEXUS_CAPABILITY_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  try {
    run();
  } finally {
    if (originalPrivate === undefined) delete process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
    else process.env.NEXUS_CAPABILITY_PRIVATE_KEY = originalPrivate;
    if (originalPublic === undefined) delete process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
    else process.env.NEXUS_CAPABILITY_PUBLIC_KEY = originalPublic;
  }
}

function baseCapability(engine: 'stagehand' | 'skyvern'): Omit<EngineCapability, 'signature' | 'jti' | 'issuedAt'> {
  return {
    userId: 'user-1',
    engine,
    releaseId: 'release-58',
    policyVersion: engine === 'stagehand' ? STAGEHAND_PILOT_VERSION : SKYVERN_PILOT_VERSION,
    consentVersion: 'nexus-autonomy-v1',
    taskId: 'task-1',
    attempt: 1,
    cancelEpoch: 0,
    workerId: 'worker-1',
    expiresAt: new Date(Date.now() + 60 * 1000).toISOString(),
  };
}

test('pilot gate rejects env-only authority', () => {
  process.env.STAGEHAND_ENABLED = 'true';
  process.env.STAGEHAND_PILOT = 'true';
  process.env.STAGEHAND_PILOT_VERSION = STAGEHAND_PILOT_VERSION;
  try {
    assert.equal(stagehandPilotEnabled(), false);
  } finally {
    delete process.env.STAGEHAND_ENABLED;
    delete process.env.STAGEHAND_PILOT;
    delete process.env.STAGEHAND_PILOT_VERSION;
  }
});

test('Stagehand pilot gate requires a valid engine capability', () => {
  withKeys(() => {
    process.env.STAGEHAND_ENABLED = 'true';
    const cap = issueEngineCapability(baseCapability('stagehand'));
    assert.equal(stagehandPilotEnabled(cap), true);
    process.env.STAGEHAND_ENABLED = 'false';
    assert.equal(stagehandPilotEnabled(cap), false);
    delete process.env.STAGEHAND_ENABLED;
  });
});

test('Skyvern pilot gate requires a valid engine capability', () => {
  withKeys(() => {
    process.env.SKYVERN_ENABLED = 'true';
    const cap = issueEngineCapability(baseCapability('skyvern'));
    assert.equal(skyvernPilotEnabled(cap), true);
    process.env.SKYVERN_ENABLED = 'false';
    assert.equal(skyvernPilotEnabled(cap), false);
    delete process.env.SKYVERN_ENABLED;
  });
});
