import test from 'node:test';
import assert from 'node:assert/strict';
import { getTenantOpenRouterKeyRef } from './openrouter';

test('getTenantOpenRouterKeyRef reads from Keychain and never falls back to OPENROUTER_API_KEY', async () => {
  const saved = {
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    NEXUS_TEST_OPENROUTER_API_KEY: process.env.NEXUS_TEST_OPENROUTER_API_KEY,
    NEXUS_ISOLATED_RUNTIME: process.env.NEXUS_ISOLATED_RUNTIME,
    NEXUS_LOCAL_MODE: process.env.NEXUS_LOCAL_MODE,
  };

  try {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.NEXUS_TEST_OPENROUTER_API_KEY;
    process.env.NEXUS_ISOLATED_RUNTIME = 'false';
    process.env.NEXUS_LOCAL_MODE = 'false';

    // Without Keychain (or a test fallback) no key is returned.
    const ref = await getTenantOpenRouterKeyRef('user-1');
    assert.equal(ref, null);

    // The legacy process-global OPENROUTER_API_KEY must not be used.
    process.env.OPENROUTER_API_KEY = 'sk-or-v1-legacy';
    const legacy = await getTenantOpenRouterKeyRef('user-1');
    assert.equal(legacy, null, 'OPENROUTER_API_KEY must not be used as a fallback in any mode');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k as keyof typeof saved];
      else process.env[k as keyof typeof saved] = v;
    }
  }
});

test('getTenantOpenRouterKeyRef uses the test key only in explicit isolated runtime mode', async () => {
  const saved = {
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    NEXUS_TEST_OPENROUTER_API_KEY: process.env.NEXUS_TEST_OPENROUTER_API_KEY,
    NEXUS_ISOLATED_RUNTIME: process.env.NEXUS_ISOLATED_RUNTIME,
    NEXUS_LOCAL_MODE: process.env.NEXUS_LOCAL_MODE,
  };

  try {
    delete process.env.OPENROUTER_API_KEY;
    process.env.NEXUS_TEST_OPENROUTER_API_KEY = 'sk-or-v1-test';
    process.env.NEXUS_LOCAL_MODE = 'false';

    process.env.NEXUS_ISOLATED_RUNTIME = 'false';
    const nonIsolated = await getTenantOpenRouterKeyRef('user-1');
    assert.equal(nonIsolated, null, 'test key must not work outside isolated runtime');

    process.env.NEXUS_ISOLATED_RUNTIME = 'true';
    const isolated = await getTenantOpenRouterKeyRef('user-1');
    assert.equal(isolated, 'sk-or-v1-test', 'test key must work inside isolated runtime');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k as keyof typeof saved];
      else process.env[k as keyof typeof saved] = v;
    }
  }
});
