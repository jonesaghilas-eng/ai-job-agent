import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { OPTIONS, POST } from './route';

function makeRequest(method: string, origin: string | null, body?: object) {
  const headers = new Headers();
  if (origin) headers.set('origin', origin);
  return new Request('http://localhost:3210/api/apply/connector-import', {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('connector-import CORS', () => {
  beforeEach(() => {
    delete process.env.NEXUS_CONNECTOR_ORIGIN;
  });

  it('OPTIONS returns 204 with allowed origin for localhost', async () => {
    const res = await OPTIONS(makeRequest('OPTIONS', 'http://localhost:3210'));
    assert.strictEqual(res.status, 204);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), 'http://localhost:3210');
    assert.strictEqual(res.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
    assert.strictEqual(res.headers.get('access-control-allow-headers'), 'Content-Type');
  });

  it('OPTIONS returns 204 with allowed origin for 127.0.0.1', async () => {
    const res = await OPTIONS(makeRequest('OPTIONS', 'http://127.0.0.1:3210'));
    assert.strictEqual(res.status, 204);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), 'http://127.0.0.1:3210');
  });

  it('OPTIONS returns 403 for a disallowed origin', async () => {
    const res = await OPTIONS(makeRequest('OPTIONS', 'https://evil.com'));
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), null);
  });

  it('POST returns 403 for a disallowed origin without checking token', async () => {
    const res = await POST(makeRequest('POST', 'https://evil.com', { token: 'nxc_abc' }));
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), null);
  });

  it('POST returns 401 with CORS headers for an allowed origin and invalid token', async () => {
    const res = await POST(makeRequest('POST', 'http://localhost:3210', { token: 'bad' }));
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), 'http://localhost:3210');
  });

  it('POST honours NEXUS_CONNECTOR_ORIGIN env override', async () => {
    process.env.NEXUS_CONNECTOR_ORIGIN = 'https://connector.example.com';
    const res = await POST(makeRequest('POST', 'https://connector.example.com', { token: 'bad' }));
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), 'https://connector.example.com');
  });

  it('allows nexus.local origins when NEXUS_CONNECTOR_ORIGIN is set to app.nexus.local', async () => {
    process.env.NEXUS_CONNECTOR_ORIGIN = 'https://app.nexus.local';

    const app = await OPTIONS(makeRequest('OPTIONS', 'https://app.nexus.local'));
    assert.strictEqual(app.status, 204);
    assert.strictEqual(app.headers.get('access-control-allow-origin'), 'https://app.nexus.local');

    const root = await OPTIONS(makeRequest('OPTIONS', 'https://nexus.local'));
    assert.strictEqual(root.status, 204);
    assert.strictEqual(root.headers.get('access-control-allow-origin'), 'https://nexus.local');
  });
});
