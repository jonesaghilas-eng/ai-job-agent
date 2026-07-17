import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runtimeGate } from './runtime-gate.js';

test('runtime gate fails closed for pause and drain markers', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-runtime-gate-'));
  try {
    assert.deepEqual(runtimeGate(directory), { blocked: false, mode: 'RUNNING', marker: null });
    const draining = path.join(directory, 'draining');
    fs.writeFileSync(draining, 'upgrade\n', { mode: 0o600 });
    assert.deepEqual(runtimeGate(directory), { blocked: true, mode: 'DRAINING', marker: draining });

    const paused = path.join(directory, 'paused');
    fs.writeFileSync(paused, 'operator\n', { mode: 0o600 });
    assert.deepEqual(runtimeGate(directory), { blocked: true, mode: 'PAUSED', marker: paused });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

