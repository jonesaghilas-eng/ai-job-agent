/** Local Skyvern runtime smoke test; it never creates a browser task or model call. */
import os from 'node:os';
import { BrowserActionBroker } from '../worker/src/modules/browser-action-broker';
import { startSkyvernActionAdapter } from '../worker/src/modules/skyvern-action-adapter';
import { startSkyvernModelGateway } from '../worker/src/modules/skyvern-model-gateway';
import { ensureLocalSkyvern, shutdownLocalSkyvern, skyvernMemoryReady } from '../worker/src/modules/skyvern';

async function main() {
  if (process.env.NEXUS_LOCAL_SKYVERN_SMOKE !== 'true') throw new Error('NEXUS_LOCAL_SKYVERN_SMOKE=true is required');
  if (!skyvernMemoryReady(os.freemem())) throw new Error('SKYVERN_MEMORY_GUARD_BLOCKED');
  const originalFetch = globalThis.fetch;
  if (process.env.NEXUS_SKYVERN_SMOKE_DEBUG === 'true') {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await originalFetch(input, init);
      const url = String(input);
      if (url.includes('/nexus/health') || url.includes('/api/v1/internal/auth/status')) {
        // Deliberately omit headers, bodies and query strings: this reports
        // only the local readiness status during the isolated smoke test.
        console.log(`SKYVERN_SMOKE_READINESS ${url.split('?', 1)[0]} ${response.status}`);
      }
      return response;
    }) as typeof fetch;
  }
  const broker = new BrowserActionBroker({
    applyUrl: 'https://example.com/apply',
    jobKey: 'skyvern-local-smoke',
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const adapter = await startSkyvernActionAdapter({ broker, jobKey: 'skyvern-local-smoke' });
  const gateway = await startSkyvernModelGateway({ userId: 'skyvern-smoke', runId: 'skyvern-smoke', deniedValues: [] });
  try {
    await ensureLocalSkyvern(adapter, gateway, { startupTimeoutMs: 30_000 });
    // Do not wait for the normal five-minute idle timer in a smoke check.
    // `finally` uses the production TERM → wait → KILL helper instead.
    console.log('LOCAL_SKYVERN_SMOKE_OK');
  } finally {
    globalThis.fetch = originalFetch;
    await shutdownLocalSkyvern().catch(() => {});
    await adapter.stop().catch(() => {});
    await gateway.stop().catch(() => {});
  }
}

void main();
