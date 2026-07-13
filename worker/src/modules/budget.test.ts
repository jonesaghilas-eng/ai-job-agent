import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { checkBudget } from './budget.js';

let fetchCalls: string[] = [];
let response: Response | null = null;

async function mockFetch(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.toString());
  fetchCalls.push(url.pathname + url.search);
  if (response) return response;
  return new Response(JSON.stringify({ success: false, error: 'not found' }), { status: 404 });
}

beforeEach(() => {
  fetchCalls = [];
  response = null;
  globalThis.fetch = mockFetch as unknown as typeof fetch;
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

    const result = await checkBudget('run-1');

    assert.strictEqual(result.withinBudget, true);
    assert.strictEqual(result.tight, false);
    assert.strictEqual(result.runUsd, 0.5);
    assert.strictEqual(result.runCap, 2);
    assert.strictEqual(result.dayUsd, 1);
    assert.strictEqual(result.dayCap, 10);
    assert.ok(fetchCalls[0].startsWith('/api/worker/budget?'));
    assert.ok(fetchCalls[0].includes('runId=run-1'));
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

    await checkBudget('run with spaces');

    assert.ok(fetchCalls[0].includes('run%20with%20spaces'));
  });

  it('throws when the API reports success: false', async () => {
    response = new Response(JSON.stringify({ success: false, error: 'auth failed' }), { status: 200 });
    await assert.rejects(() => checkBudget('run-1'), /auth failed/);
  });

  it('throws on non-OK responses', async () => {
    response = new Response(JSON.stringify({}), { status: 500 });
    await assert.rejects(() => checkBudget('run-1'), /Request.*failed.*500/);
  });
});
