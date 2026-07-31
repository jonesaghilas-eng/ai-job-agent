import assert from 'node:assert/strict';
import test from 'node:test';
import { resetRuntimeConfigForTests, runtimeConfig } from './runtime-config';

function withEnv(values: Record<string, string | undefined>, run: () => void) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetRuntimeConfigForTests();
    run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetRuntimeConfigForTests();
  }
}

test('Stagehand is disabled unless a desktop pilot explicitly opts in', () => {
  withEnv({ STAGEHAND_ENABLED: undefined }, () => {
    assert.equal(runtimeConfig().browser.stagehandEnabled, false);
  });
  withEnv({ STAGEHAND_ENABLED: 'true' }, () => {
    assert.equal(runtimeConfig().browser.stagehandEnabled, true);
  });
});
