import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GET } from './route';
import { DESKTOP_BOOTSTRAP_HEADER, NATIVE_ORIGIN_HEADER } from '@/lib/request-security';

const originalBootstrap = process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN;
const bootstrap = 'profiles-route-test-bootstrap-token-1234567890';

function request(headers: Record<string, string> = {}): Request {
  return new Request('http://127.0.0.1:3210/api/v1/auth/profiles', {
    headers: { host: '127.0.0.1:3210', ...headers },
  });
}

describe('profile enumeration native boundary', () => {
  beforeEach(() => {
    process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN = bootstrap;
  });

  it('rejects localhost callers without the Keychain bootstrap proof', async () => {
    const response = await GET(request());
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, 'NATIVE_BOOTSTRAP_REQUIRED');
  });

  it('rejects a valid token asserted by a non-native origin', async () => {
    const response = await GET(request({
      [DESKTOP_BOOTSTRAP_HEADER]: bootstrap,
      [NATIVE_ORIGIN_HEADER]: 'https://evil.example',
    }));
    assert.equal(response.status, 401);
  });
});

after(() => {
  if (originalBootstrap === undefined) delete process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN;
  else process.env.NEXUS_DESKTOP_BOOTSTRAP_TOKEN = originalBootstrap;
});
