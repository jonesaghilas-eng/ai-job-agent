import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { prepareCvForBrowserAgent, cleanupCvTempFiles } from './cv-handler.js';

process.env.APP_URL = 'http://localhost:3210';
process.env.WORKER_SECRET = 'secret';

beforeEach(async () => {
  cleanupCvTempFiles();
  globalThis.fetch = async () =>
    new Response(Buffer.from('fake cv bytes'), {
      headers: {
        'x-filename': 'Generated-CV.pdf',
        'content-type': 'application/pdf',
      },
    }) as unknown as Response;
});

describe('cv-handler', () => {
  it('keeps a temp CV file alive until cleanupCvTempFiles is called', async () => {
    const result = await prepareCvForBrowserAgent('job-test', 'user-test');
    assert.ok(result, 'expected a CV temp path');
    assert.ok(fs.existsSync(result.path), 'temp file should exist after prepare');

    cleanupCvTempFiles();
    assert.ok(!fs.existsSync(result.path), 'temp file should be removed by cleanup');
  });
});
