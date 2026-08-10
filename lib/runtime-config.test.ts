import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { resetRuntimeConfigForTests, runtimeConfig } from './runtime-config';

function withEnv(values: Record<string, string | undefined>, run: () => void) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetRuntimeConfigForTests();
    run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetRuntimeConfigForTests();
  }
}

function generateCapabilityKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    private: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    public: publicKey.export({ type: 'spki', format: 'pem' }) as string,
  };
}

test('Stagehand runtime disabled when the hard switch is off', () => {
  withEnv({
    STAGEHAND_ENABLED: 'false',
    NEXUS_CAPABILITY_PRIVATE_KEY: 'private-key',
    NEXUS_CAPABILITY_PUBLIC_KEY: 'public-key',
  }, () => {
    assert.equal(runtimeConfig().browser.stagehandEnabled, false);
  });
});

test('Stagehand runtime disabled when capability keys are missing', () => {
  withEnv({
    STAGEHAND_ENABLED: 'true',
    NEXUS_CAPABILITY_PRIVATE_KEY: undefined,
    NEXUS_CAPABILITY_PUBLIC_KEY: undefined,
  }, () => {
    assert.equal(runtimeConfig().browser.stagehandEnabled, false);
  });
});

test('Stagehand runtime ready when the control plane can issue a capability', () => {
  const keys = generateCapabilityKeys();
  withEnv({
    STAGEHAND_ENABLED: 'true',
    NEXUS_CAPABILITY_PRIVATE_KEY: keys.private,
    NEXUS_CAPABILITY_PUBLIC_KEY: keys.public,
  }, () => {
    assert.equal(runtimeConfig().browser.stagehandEnabled, true);
    assert.equal(runtimeConfig().browser.stagehandOwned, false);
  });
});

test('Skyvern runtime ready when the control plane can issue a capability', () => {
  const keys = generateCapabilityKeys();
  withEnv({
    SKYVERN_ENABLED: 'true',
    NEXUS_CAPABILITY_PRIVATE_KEY: keys.private,
    NEXUS_CAPABILITY_PUBLIC_KEY: keys.public,
  }, () => {
    assert.equal(runtimeConfig().browser.skyvernEnabled, true);
  });
});

test('Engine runtime readiness ignores NEXUS_STAGEHAND_CAPABILITY env', () => {
  const keys = generateCapabilityKeys();
  withEnv({
    STAGEHAND_ENABLED: 'false',
    NEXUS_CAPABILITY_PRIVATE_KEY: keys.private,
    NEXUS_CAPABILITY_PUBLIC_KEY: keys.public,
    NEXUS_STAGEHAND_CAPABILITY: 'some-fake-value',
  }, () => {
    assert.equal(runtimeConfig().browser.stagehandEnabled, false);
  });
});

test('Worker engine runtime ready with public key and APP_URL', () => {
  const keys = generateCapabilityKeys();
  withEnv({
    STAGEHAND_ENABLED: 'true',
    NEXUS_CAPABILITY_PRIVATE_KEY: undefined,
    NEXUS_CAPABILITY_PUBLIC_KEY: keys.public,
    APP_URL: 'http://127.0.0.1:3210',
  }, () => {
    assert.equal(runtimeConfig().browser.stagehandEnabled, true);
  });
});
