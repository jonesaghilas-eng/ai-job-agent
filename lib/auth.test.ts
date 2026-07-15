import { test } from 'node:test';
import assert from 'node:assert';
import { getCurrentUser } from './auth';

test('getCurrentUser throws when local identity env vars are missing', async () => {
  const oldEmail = process.env.NEXUS_LOCAL_USER_EMAIL;
  const oldName = process.env.NEXUS_LOCAL_USER_NAME;
  delete process.env.NEXUS_LOCAL_USER_EMAIL;
  delete process.env.NEXUS_LOCAL_USER_NAME;

  // There is intentionally no Next request context in this unit test. The
  // resolver must fail closed instead of treating the process/loopback as the
  // configured owner.
  await assert.rejects(getCurrentUser(), /UNAUTHENTICATED/);

  process.env.NEXUS_LOCAL_USER_EMAIL = oldEmail;
  process.env.NEXUS_LOCAL_USER_NAME = oldName;
});
