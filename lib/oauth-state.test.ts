import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  oauthStateCookieMatches,
  safeLocalPath,
  signGmailOAuthState,
  verifyGmailOAuthState,
} from './oauth-state';

const originalSecret = process.env.NEXUS_SESSION_SECRET;

before(() => {
  process.env.NEXUS_SESSION_SECRET = 'oauth-session-secret-that-is-long-enough-for-tests';
});

after(() => {
  if (originalSecret === undefined) delete process.env.NEXUS_SESSION_SECRET;
  else process.env.NEXUS_SESSION_SECRET = originalSecret;
});

test('signed Gmail state binds user and safe local return path', () => {
  const value = signGmailOAuthState('user-1', '/applications?gmail=1');
  const state = verifyGmailOAuthState(value);
  assert.equal(state?.sub, 'user-1');
  assert.equal(state?.next, '/applications?gmail=1');
  assert.equal(oauthStateCookieMatches(value, value), true);
});

test('OAuth return path rejects external, scheme-relative and backslash paths', () => {
  assert.equal(safeLocalPath('https://evil.example'), '/profile');
  assert.equal(safeLocalPath('//evil.example'), '/profile');
  assert.equal(safeLocalPath('/\\evil.example'), '/profile');
});

test('tampered signed Gmail state is rejected', () => {
  const value = signGmailOAuthState('user-1', '/profile');
  const tampered = `${value.slice(0, -1)}${value.endsWith('a') ? 'b' : 'a'}`;
  assert.equal(verifyGmailOAuthState(tampered), null);
  assert.equal(oauthStateCookieMatches(value, tampered), false);
});

