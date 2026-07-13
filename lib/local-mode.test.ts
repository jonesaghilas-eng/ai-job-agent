import { test } from 'node:test';
import assert from 'node:assert';
import { LOCAL_USER_EMAIL, LOCAL_USER_NAME } from './local-mode';

test('LOCAL_USER_EMAIL throws when NEXUS_LOCAL_USER_EMAIL is missing', () => {
  const old = process.env.NEXUS_LOCAL_USER_EMAIL;
  delete process.env.NEXUS_LOCAL_USER_EMAIL;
  assert.throws(() => LOCAL_USER_EMAIL(), /Missing required environment variable: NEXUS_LOCAL_USER_EMAIL/);
  process.env.NEXUS_LOCAL_USER_EMAIL = old;
});

test('LOCAL_USER_NAME throws when NEXUS_LOCAL_USER_NAME is missing', () => {
  const old = process.env.NEXUS_LOCAL_USER_NAME;
  delete process.env.NEXUS_LOCAL_USER_NAME;
  assert.throws(() => LOCAL_USER_NAME(), /Missing required environment variable: NEXUS_LOCAL_USER_NAME/);
  process.env.NEXUS_LOCAL_USER_NAME = old;
});

test('LOCAL_USER_EMAIL returns lowercased value', () => {
  const oldEmail = process.env.NEXUS_LOCAL_USER_EMAIL;
  const oldName = process.env.NEXUS_LOCAL_USER_NAME;
  process.env.NEXUS_LOCAL_USER_EMAIL = 'Test@Example.COM';
  process.env.NEXUS_LOCAL_USER_NAME = 'Test User';
  assert.strictEqual(LOCAL_USER_EMAIL(), 'test@example.com');
  assert.strictEqual(LOCAL_USER_NAME(), 'Test User');
  process.env.NEXUS_LOCAL_USER_EMAIL = oldEmail;
  process.env.NEXUS_LOCAL_USER_NAME = oldName;
});
