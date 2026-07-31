import test from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '@prisma/client';
import { tenantScopedModelNames } from './db';

test('every Prisma model carrying user_id is automatically tenant scoped', () => {
  const expected = Prisma.dmmf.datamodel.models
    .filter((model) => model.fields.some((field) => field.name === 'user_id'))
    .map((model) => model.name)
    .sort();

  assert.deepEqual(tenantScopedModelNames(), expected);
  assert.ok(expected.includes('ApiKey'));
  assert.ok(expected.includes('AutomationSession'));
});
