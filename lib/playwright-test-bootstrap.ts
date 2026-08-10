import { generateKeyPairSync } from 'node:crypto';
import { resolvePlaywrightBrowsers } from './playwright-resolver.js';

/**
 * Test bootstrap entry point for Playwright browser resolution.
 * This file is loaded with `node --import ./lib/playwright-test-bootstrap.ts --test ...`
 * and must succeed before any test can use `chromium.launch()`.
 */

function setupTestEngineKeys() {
  if (process.env.NEXUS_CAPABILITY_PRIVATE_KEY && process.env.NEXUS_CAPABILITY_PUBLIC_KEY) {
    return;
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  process.env.NEXUS_CAPABILITY_PRIVATE_KEY = privatePem;
  process.env.NEXUS_CAPABILITY_PUBLIC_KEY = publicPem;
}

try {
  // Tests run against a transient cache that does not ship a release manifest.
  process.env.NEXUS_ALLOW_UNVERIFIED_BROWSER = process.env.NEXUS_ALLOW_UNVERIFIED_BROWSER ?? 'true';
  setupTestEngineKeys();
  const resolved = resolvePlaywrightBrowsers();
  if (process.env.NEXUS_PLAYWRIGHT_CACHE) {
    console.error(`[playwright-resolver] using ${resolved.cacheRoot} (revision ${resolved.revision}, ${resolved.platform})`);
  }
} catch (err) {
  console.error('[playwright-resolver] FATAL:', err instanceof Error ? err.message : String(err));
  process.exit(1);
}
