import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startStagehandModelGateway } from './stagehand-model-gateway.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('Stagehand model gateway', () => {
  it('looks up dispatch status and releases on a pre-dispatch local denial', async () => {
    const apiBodies: Array<Record<string, unknown>> = [];
    const upstreamBodies: Array<Record<string, unknown>> = [];
    let gatewayPort = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === '127.0.0.1' && Number(url.port) === gatewayPort) {
        return originalFetch(input, init);
      }
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (url.hostname === 'localhost' && url.pathname === '/api/worker/budget') {
        apiBodies.push(body);
        if (url.searchParams.has('reservationId')) {
          return Response.json({ success: true, dispatchStatus: 'NOT_DISPATCHED' });
        }
        if (body.action === 'reserve') return Response.json({ success: true, reservationId: 'stagehand-reservation-2' });
        return Response.json({ success: true });
      }
      if (url.hostname === 'localhost' && url.pathname === '/api/worker/model-gateway') {
        const gatewayBody = body as { request: Record<string, unknown> };
        upstreamBodies.push(gatewayBody.request);
        return new Response(JSON.stringify({ success: false, error: 'MODEL_GATEWAY_CONSENT_REQUIRED' }), { status: 409 });
      }
      throw new Error(`Unexpected fetch ${url.href}`);
    }) as typeof fetch;

    const gateway = await startStagehandModelGateway({
      jobKey: 'job-1',
      applyUrl: 'https://ats.example/jobs/1',
      title: 'Engineer',
      company: 'Example',
      userId: 'user-1',
      autopilotRunId: 'run-1',
      applyAccount: { email: 'candidate@example.com', password: 'password' },
    });
    gatewayPort = Number(new URL(gateway.url).port);
    try {
      const response = await fetch(`${gateway.url}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gateway.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'Describe the public form fields.' }] }),
      });
      assert.equal(response.status, 402);
      const release = apiBodies.find((b) => b.action === 'release');
      assert.ok(release, 'pre-dispatch denial must release the reservation');
    } finally {
      await gateway.stop();
    }
  });

  it('blocks candidate secrets and pins the only approved text model behind a reservation', async () => {
    const apiBodies: Array<Record<string, unknown>> = [];
    const upstreamBodies: Array<Record<string, unknown>> = [];
    let gatewayPort = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === '127.0.0.1' && Number(url.port) === gatewayPort) {
        return originalFetch(input, init);
      }
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (url.hostname === 'localhost' && url.pathname === '/api/worker/budget') {
        apiBodies.push(body);
        if (body.action === 'reserve') return Response.json({ success: true, reservationId: 'stagehand-reservation-1' });
        return Response.json({ success: true });
      }
      if (url.hostname === 'localhost' && url.pathname === '/api/worker/model-gateway') {
        const gatewayBody = body as { request: Record<string, unknown> };
        upstreamBodies.push(gatewayBody.request);
        return Response.json({
          success: true,
          upstreamStatus: 200,
          body: {
            id: 'completion-1',
            model: 'deepseek/deepseek-v4-flash',
            choices: [],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          },
        });
      }
      throw new Error(`Unexpected fetch ${url.href}`);
    }) as typeof fetch;

    const gateway = await startStagehandModelGateway({
      jobKey: 'job-1',
      applyUrl: 'https://ats.example/jobs/1',
      title: 'Engineer',
      company: 'Example',
      userId: 'user-1',
      autopilotRunId: 'run-1',
      applyAccount: { email: 'secret-candidate@example.com', password: 'sentinel-password' },
    });
    gatewayPort = Number(new URL(gateway.url).port);
    try {
      const denied = await fetch(`${gateway.url}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gateway.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'secret-candidate@example.com' }] }),
      });
      assert.equal(denied.status, 422);
      assert.equal(apiBodies.length, 0);
      assert.equal(upstreamBodies.length, 0);

      const allowed = await fetch(`${gateway.url}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gateway.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/gpt-4o',
          models: ['expensive/fallback'],
          fallback_models: ['expensive/fallback'],
          stream: true,
          max_tokens: 99_999,
          messages: [{ role: 'user', content: 'Describe the public form fields.' }],
        }),
      });
      assert.equal(allowed.status, 200);
      assert.equal(apiBodies[0].action, 'reserve');
      assert.equal(apiBodies[0].model, 'deepseek/deepseek-v4-flash');
      assert.ok(Number(apiBodies[0].maxUsd) > 0 && Number(apiBodies[0].maxUsd) <= 0.001);
      assert.equal(upstreamBodies.length, 1);
      assert.equal(upstreamBodies[0].model, 'deepseek/deepseek-v4-flash');
      assert.equal(upstreamBodies[0].stream, false);
      assert.equal(upstreamBodies[0].max_tokens, 512);
      assert.equal('models' in upstreamBodies[0], false);
      assert.equal('fallback_models' in upstreamBodies[0], false);
      assert.equal(apiBodies[1].action, 'reconcile');
    } finally {
      await gateway.stop();
    }
  });
});
