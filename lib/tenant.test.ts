import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { runAsOperator, runWithTenant, tenantStore } from './tenant';

test('parallel tenant contexts never bleed into each other', async () => {
  const seen = await Promise.all([
    runWithTenant('tenant-a', async () => {
      await delay(10);
      return tenantStore()?.userId;
    }),
    runWithTenant('tenant-b', async () => {
      await delay(1);
      return tenantStore()?.userId;
    }),
    runAsOperator(async () => {
      await delay(5);
      return tenantStore()?.userId;
    }),
  ]);

  assert.deepEqual(seen, ['tenant-a', 'tenant-b', null]);
});
