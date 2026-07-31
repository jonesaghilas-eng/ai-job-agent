import assert from 'node:assert/strict';
import test from 'node:test';
import { localSkyvernPid } from './skyvern-pid';

test('local Skyvern status accepts legacy PID files and managed JSON metadata', () => {
  assert.equal(localSkyvernPid('4242\n'), 4242);
  assert.equal(localSkyvernPid('{"pid":4243,"nonce":"not returned to callers"}\n'), 4243);
});

test('local Skyvern status rejects malformed and unsafe PID metadata', () => {
  for (const value of ['', '0', '1', '-9', '{}', '{"pid":"no"}', '{bad']) {
    assert.equal(localSkyvernPid(value), null, value);
  }
});
