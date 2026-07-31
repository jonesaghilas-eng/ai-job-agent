import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeModelRequest } from './route';

test('model gateway accepts only the Nexus-owned request envelope', () => {
  const safe = sanitizeModelRequest('text', {
    model: 'attacker/expensive',
    stream: true,
    max_tokens: 999_999,
    messages: [{ role: 'user', content: 'Map public field labels.' }],
  });
  assert.ok(safe);
  assert.equal(safe.model, 'deepseek/deepseek-v4-flash');
  assert.equal(safe.stream, false);
  assert.equal(safe.max_tokens, 512);
  assert.deepEqual(safe.provider, {
    allow_fallbacks: false,
    data_collection: 'deny',
    zdr: true,
    max_price: { prompt: 0.09, completion: 0.18 },
  });
});

test('model gateway blocks routing, plugins, browser tools and text-image bypasses', () => {
  const base = { messages: [{ role: 'user', content: 'hello' }] };
  for (const injected of [
    { plugins: [{ id: 'web' }] },
    { provider: { allow_fallbacks: true } },
    { models: ['openai/gpt-4o'] },
    { tools: [{ type: 'function' }] },
    { web_search_options: {} },
    { route: 'fallback' },
    { transforms: ['middle-out'] },
  ]) {
    assert.equal(sanitizeModelRequest('text', { ...base, ...injected }), null);
  }
  assert.equal(sanitizeModelRequest('text', {
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'data:image/png;base64,abc' }] }],
  }), null);
});
