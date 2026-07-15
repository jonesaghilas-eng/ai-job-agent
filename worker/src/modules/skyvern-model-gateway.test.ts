import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startSkyvernModelGateway } from './skyvern-model-gateway.js';

describe('Skyvern model gateway', () => {
  it('keeps the real model key host-side and enforces data reduction/model pinning', async () => {
    const realKey = 'sk-or-real-sentinel-key';
    const originalFetch = globalThis.fetch;
    const upstreamCalls: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      if (url.startsWith('http://127.0.0.1:')) return originalFetch(input, init);
      upstreamCalls.push({
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({ id: 'completion-1', choices: [] });
    }) as typeof fetch;
    const gateway = await startSkyvernModelGateway({
      openRouterApiKey: realKey,
      deniedValues: ['candidate-secret@example.com', 'sentinel-password'],
    });
    try {
      const denied = await fetch(`${gateway.url}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gateway.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'expensive/fallback', messages: [{ role: 'user', content: 'candidate-secret@example.com' }] }),
      });
      assert.equal(denied.status, 422);
      assert.equal(upstreamCalls.length, 0);

      const allowed = await fetch(`${gateway.url}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gateway.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'expensive/fallback', stream: true, fallback_models: ['other'], messages: [] }),
      });
      assert.equal(allowed.status, 200);
      assert.equal(upstreamCalls.length, 1);
      assert.equal(upstreamCalls[0].headers.get('authorization'), `Bearer ${realKey}`);
      assert.equal(upstreamCalls[0].body.model, 'qwen/qwen3-vl-8b-instruct');
      assert.equal(upstreamCalls[0].body.stream, false);
      assert.equal('fallback_models' in upstreamCalls[0].body, false);

      const unauthorized = await originalFetch(`${gateway.url}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong', 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(unauthorized.status, 401);
    } finally {
      globalThis.fetch = originalFetch;
      await gateway.stop();
    }
  });
});
