import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { prepareCvForBrowserAgent, cleanupCvTempFiles, uploadCv } from './cv-handler.js';
import { isCvUploadLabel } from './form-extractor.js';
import type { AutonomyPolicy } from './autonomy-policy.js';
import type { QueueItem } from './types.js';

process.env.APP_URL = 'http://localhost:3210';
process.env.WORKER_SECRET = 'secret';

beforeEach(async () => {
  cleanupCvTempFiles();
  globalThis.fetch = async () =>
    new Response(Buffer.from('fake cv bytes'), {
      headers: {
        'x-filename': 'Generated-CV.pdf',
        'content-type': 'application/pdf',
        'x-nexus-document-hash': 'a'.repeat(64),
      },
    }) as unknown as Response;
});

describe('cv-handler', () => {
  it('accepts only explicitly CV-labelled upload slots', () => {
    assert.equal(isCvUploadLabel('Ladda upp CV'), true);
    assert.equal(isCvUploadLabel('Upload resume'), true);
    assert.equal(isCvUploadLabel('Upload file'), false);
    assert.equal(isCvUploadLabel('CV / cover letter'), false);
    assert.equal(isCvUploadLabel('Profile photo'), false);
  });

  it('keeps a temp CV file alive until cleanupCvTempFiles is called', async () => {
    const result = await prepareCvForBrowserAgent('job-test', 'user-test');
    assert.ok(result, 'expected a CV temp path');
    assert.ok(fs.existsSync(result.path), 'temp file should exist after prepare');
    assert.equal(fs.statSync(result.path).mode & 0o777, 0o600, 'CV temp files must be owner-only');

    cleanupCvTempFiles();
    assert.ok(!fs.existsSync(result.path), 'temp file should be removed by cleanup');
  });

  it('performs zero file attachments when no CV_UPLOAD grant can be consumed', async () => {
    let attached = 0;
    globalThis.fetch = async (input) => {
      if (String(input).includes('/api/worker/cv')) {
        return new Response(Buffer.from('fake cv bytes'), {
          headers: {
            'x-filename': 'CV.pdf',
            'content-type': 'application/pdf',
            'x-nexus-document-hash': 'a'.repeat(64),
          },
        });
      }
      return Response.json({ success: true, ok: false, reason: 'CONSENT_REQUIRED' }, { status: 409 });
    };
    const policy: AutonomyPolicy = {
      version: 'nexus-autonomy-v1',
      enabled: true,
      paused: false,
      maxDailySubmits: 3,
      maxConcurrentBrowsers: 1,
      minScoreThreshold: 85,
      budgets: { dayUsd: 0.03, missionUsd: 0.01, visionUsd: 0.005 },
      models: { text: 'deepseek/deepseek-v4-flash', vision: 'qwen/qwen3-vl-8b-instruct' },
      engineOrder: ['playwright', 'stagehand', 'skyvern'],
      sourceAllowList: [],
      sourceBlockList: [],
      consents: {
        submit: '',
        email_send: '',
        portal_account_create: '',
        cv_upload: 'nexus-autonomy-v1',
        terms_accept: '',
      },
    };
    const item = {
      jobKey: 'job-no-grant',
      userId: 'user-no-grant',
      applyUrl: 'https://jobs.example.com/1',
      title: 'Role',
      company: 'Company',
      applyTaskId: 'task-1',
      attemptCount: 1,
      workerId: 'worker-1',
      cancelEpoch: 0,
      browserFenceToken: 'fence-token',
      browserLeaseId: 'lease-1',
      browserLeaseGeneration: 1,
      autonomyPolicy: policy,
    } satisfies QueueItem;
    const page = { url: () => 'https://jobs.example.com/form' };
    const handle = { setInputFiles: async () => { attached++; } };
    const count = await uploadCv(
      item,
      [handle] as never[],
      page as never,
      {} as never,
    );
    assert.equal(count, 0);
    assert.equal(attached, 0);
  });
});
