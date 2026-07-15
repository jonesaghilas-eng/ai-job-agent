import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import {
  hashDeviceSessionId,
  signDeviceSession,
  verifyDeviceSession,
  type DeviceSession,
} from './device-session';

const originalSecret = process.env.NEXUS_SESSION_SECRET;
const sessionSecret = 'session-secret-that-is-independent-and-long-enough-1234';

before(() => {
  process.env.NEXUS_SESSION_SECRET = sessionSecret;
});

after(() => {
  if (originalSecret === undefined) delete process.env.NEXUS_SESSION_SECRET;
  else process.env.NEXUS_SESSION_SECRET = originalSecret;
});

function session(): DeviceSession {
  return {
    v: 2,
    sub: 'user-1',
    pairingId: 'pairing-1',
    sid: randomBytes(32).toString('base64url'),
    exp: Date.now() + 60_000,
  };
}

test('v2 device session round-trips with sid binding', () => {
  const value = session();
  assert.deepEqual(verifyDeviceSession(signDeviceSession(value)), value);
  assert.equal(hashDeviceSessionId(value.sid), hashDeviceSessionId(value.sid));
  assert.notEqual(hashDeviceSessionId(value.sid), hashDeviceSessionId(randomBytes(32).toString('base64url')));
});

test('legacy pairing-only cookie is rejected', () => {
  const legacyPayload = Buffer.from(JSON.stringify({
    sub: 'user-1',
    pairingId: 'pairing-1',
    exp: Date.now() + 60_000,
  })).toString('base64url');
  assert.equal(verifyDeviceSession(`${legacyPayload}.not-a-valid-v2-signature`), null);
});

test('device session cannot be verified with another session secret', () => {
  const signed = signDeviceSession(session());
  process.env.NEXUS_SESSION_SECRET = 'a-different-session-secret-that-is-long-enough-5678';
  assert.equal(verifyDeviceSession(signed), null);
  process.env.NEXUS_SESSION_SECRET = sessionSecret;
});

test('device session rejects missing independent secret instead of using worker secret', () => {
  const worker = process.env.WORKER_SECRET;
  process.env.WORKER_SECRET = sessionSecret;
  delete process.env.NEXUS_SESSION_SECRET;
  assert.throws(() => signDeviceSession(session()), /NEXUS_SESSION_SECRET/);
  process.env.NEXUS_SESSION_SECRET = sessionSecret;
  if (worker === undefined) delete process.env.WORKER_SECRET;
  else process.env.WORKER_SECRET = worker;
});

