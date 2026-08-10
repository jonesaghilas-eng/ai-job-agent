import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startSkyvernModelGateway } from './skyvern-model-gateway.js';

describe('Skyvern model gateway', () => {
  it('keeps the real model key host-side and enforces data reduction/model pinning', async () => {
    const originalFetch = globalThis.fetch;
    const upstreamCalls: Array<Record<string, unknown>> = [];
    const budgetCalls: Array<Record<string, unknown>> = [];
    let gatewayPort = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === '127.0.0.1' && Number(parsed.port) === gatewayPort) return originalFetch(input, init);
      if (parsed.hostname === 'localhost' && parsed.pathname === '/api/worker/budget') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        budgetCalls.push(body);
        return Response.json(body.action === 'reserve' ? { success: true, reservationId: 'vision-reservation-1' } : { success: true });
      }
      if (parsed.hostname === 'localhost' && parsed.pathname === '/api/worker/model-gateway') {
        const body = JSON.parse(String(init?.body)) as { request: Record<string, unknown> };
        upstreamCalls.push(body.request);
        return Response.json({ success: true, upstreamStatus: 200, body: { id: 'completion-1', model: 'qwen/qwen3-vl-8b-instruct', choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } } });
      }
      throw new Error(`Unexpected fetch ${url}`);
    }) as typeof fetch;
    const gateway = await startSkyvernModelGateway({
      userId: 'user-1',
      runId: 'run-1',
      deniedValues: ['candidate-secret@example.com', 'sentinel-password'],
    });
    gatewayPort = Number(new URL(gateway.url).port);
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
      assert.equal(upstreamCalls[0].model, 'qwen/qwen3-vl-8b-instruct');
      assert.equal(upstreamCalls[0].stream, false);
      assert.equal('fallback_models' in upstreamCalls[0], false);
      assert.equal(budgetCalls[0].action, 'reserve');
      assert.equal(budgetCalls[1].action, 'reconcile');

      const second = await fetch(`${gateway.url}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gateway.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'Second bounded observation.' }] }),
      });
      assert.equal(second.status, 200);
      const third = await fetch(`${gateway.url}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gateway.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'A third call must never reach OpenRouter.' }] }),
      });
      assert.equal(third.status, 402);
      assert.equal(upstreamCalls.length, 2);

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
