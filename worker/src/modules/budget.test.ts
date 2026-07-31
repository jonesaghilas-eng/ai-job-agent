import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import {
  checkBudget,
  reconcileVisionBudget,
  releaseVisionBudget,
  reserveVisionBudget,
  VISION_MAX_USD,
  VISION_MODEL,
} from './budget.js';

let fetchCalls: string[] = [];
let fetchBodies: Record<string, unknown>[] = [];
let response: Response | null = null;

async function mockFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.toString());
  fetchCalls.push(url.pathname + url.search);
  if (init?.body) fetchBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
  if (response) return response;
  return new Response(JSON.stringify({ success: false, error: 'not found' }), { status: 404 });
}

beforeEach(() => {
  fetchCalls = [];
  fetchBodies = [];
  response = null;
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

describe('vision reservations', () => {
  it('reserves the fixed Qwen vision ceiling before escalation', async () => {
    response = Response.json({ success: true, reservationId: 'reservation-1' });

    const result = await reserveVisionBudget({
      runId: 'autopilot-1',
      userId: 'user-1',
      maxUsd: VISION_MAX_USD,
      idempotencyKey: 'test-vision-call-1',
    });

    assert.strictEqual(result.reservationId, 'reservation-1');
    assert.deepStrictEqual(fetchBodies[0], {
      action: 'reserve',
      runId: 'autopilot-1',
      userId: 'user-1',
      node: 'VISION_SKYVERN',
      model: VISION_MODEL,
      maxUsd: VISION_MAX_USD,
      vision: true,
      idempotencyKey: 'test-vision-call-1',
    });
  });

  it('reconciles reported provider usage and can release unused reservations', async () => {
    response = Response.json({ success: true });

    await reconcileVisionBudget({
      reservationId: 'reservation-1',
      userId: 'user-1',
      actualUsd: 0.004,
      inputTokens: 120,
      outputTokens: 30,
    });
    await releaseVisionBudget('reservation-2', 'user-1');

    assert.strictEqual(fetchBodies[0].action, 'reconcile');
    assert.strictEqual(fetchBodies[0].actualUsd, 0.004);
    assert.strictEqual(fetchBodies[1].action, 'release');
  });
});

describe('checkBudget', () => {
  it('returns budget status from the API', async () => {
    response = new Response(
      JSON.stringify({
        success: true,
        withinBudget: true,
        tight: false,
        runUsd: 0.5,
        runCap: 2,
        dayUsd: 1,
        dayCap: 10,
      }),
      { status: 200 },
    );

    const result = await checkBudget('run-1', 'user-1');

    assert.strictEqual(result.withinBudget, true);
    assert.strictEqual(result.tight, false);
    assert.strictEqual(result.runUsd, 0.5);
    assert.strictEqual(result.runCap, 2);
    assert.strictEqual(result.dayUsd, 1);
    assert.strictEqual(result.dayCap, 10);
    assert.ok(fetchCalls[0].startsWith('/api/worker/budget?'));
    assert.ok(fetchCalls[0].includes('runId=run-1'));
    assert.ok(fetchCalls[0].includes('userId=user-1'));
  });

  it('encodes the runId', async () => {
    response = new Response(
      JSON.stringify({
        success: true,
        withinBudget: true,
        tight: false,
        runUsd: 0,
        runCap: 1,
        dayUsd: 0,
        dayCap: 5,
      }),
      { status: 200 },
    );

    await checkBudget('run with spaces', 'user with spaces');

    assert.ok(fetchCalls[0].includes('run%20with%20spaces'));
    assert.ok(fetchCalls[0].includes('user%20with%20spaces'));
  });

  it('throws when the API reports success: false', async () => {
    response = new Response(JSON.stringify({ success: false, error: 'auth failed' }), { status: 200 });
    await assert.rejects(() => checkBudget('run-1', 'user-1'), /auth failed/);
  });

  it('throws on non-OK responses', async () => {
    response = new Response(JSON.stringify({}), { status: 500 });
    await assert.rejects(() => checkBudget('run-1', 'user-1'), /Request.*failed.*500/);
  });
});
