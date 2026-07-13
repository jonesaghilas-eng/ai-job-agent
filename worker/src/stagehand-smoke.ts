import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { Stagehand } from '@browserbasehq/stagehand';
import { resolveStagehandModel } from './stagehand-model.js';

const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error('OPENROUTER_API_KEY is required');

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-stagehand-smoke-'));
const stagehand = new Stagehand({
  env: 'LOCAL',
  model: resolveStagehandModel(
    { provider: 'openrouter', model: 'deepseek/deepseek/deepseek-v4-flash', apiKey },
    { apiKey, baseUrl: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek/deepseek-v4-flash' },
  ),
  localBrowserLaunchOptions: {
    userDataDir: profile,
    preserveUserDataDir: false,
    headless: true,
    connectTimeoutMs: 60_000,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  },
  selfHeal: true,
  disableAPI: true,
  experimental: true,
  disablePino: true,
});

try {
  await stagehand.init();
  const page = stagehand.context.pages()[0];
  await page.goto('data:text/html,<button id="finish" onclick="document.body.dataset.done=\'yes\'">Finish test</button>');
  const action = await stagehand.act('Click the button labeled Finish test');
  const done = await page.evaluate(() => document.body.dataset.done === 'yes');
  if (!done) throw new Error(`Stagehand action did not complete: ${JSON.stringify(action)}`);
  console.log(JSON.stringify({ ok: true, actionCompleted: true }));
} finally {
  await stagehand.close({ force: true }).catch(() => {});
  await fs.rm(profile, { recursive: true, force: true });
}
