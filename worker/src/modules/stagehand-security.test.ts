import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page } from 'playwright';
import { issueTestStagehandCapability } from '../../../lib/engine-capability-test-helpers.js';
import type { QueueItem, Session, StagehandClient, StagehandOwnedPage } from './types.js';

process.env.APP_URL = 'http://127.0.0.1:9999';
process.env.WORKER_SECRET = 'stagehand-security-test';
process.env.STAGEHAND_ENABLED = 'true';
process.env.STAGEHAND_LOCAL = 'true';
process.env.STAGEHAND_LOCAL_OWNED = 'true';
process.env.STAGEHAND_PILOT = 'true';
process.env.STAGEHAND_PILOT_VERSION = '2025-1';
process.env.STAGEHAND_PREPARE_DEADLINE_MS = '25';
process.env.STAGEHAND_ABORT_GRACE_MS = '25';
process.env.OPENROUTER_API_KEY = 'openrouter-host-test-key';
process.env.NEXUS_RELEASE_ID = 'nexus-stagehand-security-test';
process.env.NEXUS_CONFIG_HASH = 'c'.repeat(64);
const TEST_PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-stagehand-security-'));
process.env.USER_DATA_DIR = TEST_PROFILE_DIR;

globalThis.fetch = (async (input, init) => {
  if (String(input).includes('/api/worker/external-agent-runs')) {
    const body = JSON.parse(String(init?.body ?? '{}')) as { action?: string };
    const status = body.action === 'create'
      ? 'PENDING'
      : body.action === 'start'
        ? 'RUNNING'
        : body.action === 'complete'
          ? 'COMPLETED'
          : 'RUNNING';
    return Response.json({ success: true, run: { id: 'external-stagehand-test', status } });
  }
  return Response.json({ success: true });
}) as typeof fetch;

const stagehandModule = await import('./stagehand.js');
const { flushReports } = await import('./reporter.js');

const {
  captureStagehand,
  dismissCookieBanner,
  localStagehandProfileDir,
  runLocalStagehandOwnedPreparation,
  stagehandAssist,
  stagehandDeepseekModel,
  stagehandFactsBlock,
  stagehandLocalKey,
  stagehandVariables,
  verifySubmittedStagehand,
} = stagehandModule;

after(async () => {
  await flushReports().catch(() => {});
  fs.rmSync(TEST_PROFILE_DIR, { recursive: true, force: true });
});

const STAGEHAND_SECURITY_LEASE_SNAPSHOT = 'lease-stagehand-security:fence-stagehand-security:1';

function item(): QueueItem {
  return {
    applyTaskId: 'task-stagehand-security',
    applyRunId: 'run-stagehand-security',
    workerId: 'worker-stagehand-security',
    attemptCount: 1,
    cancelEpoch: 0,
    userId: 'user-stagehand-security',
    jobKey: 'job-stagehand-security',
    applyUrl: 'https://jobs.example.test/apply',
    title: 'Software Engineer',
    company: 'Example AB',
    applyAccount: {
      name: 'Sentinel Candidate',
      email: 'sentinel@example.test',
      phone: '+46701234567',
      password: 'SENTINEL-PASSWORD-DO-NOT-LEAK',
      autoCreate: true,
    },
    applyProfile: {
      city: 'SENTINEL-CITY',
      personal_number: '19121212-1212',
    },
    transientAnswers: {
      otp: '654321',
      magic_link: 'https://auth.example.test/callback?token=SENTINEL-TOKEN',
    },
    modelGatewayAuthorized: true,
    browserLeaseId: 'lease-stagehand-security',
    browserFenceToken: 'fence-stagehand-security',
    browserLeaseGeneration: 1,
    policyHash: 'a'.repeat(64),
    factHash: 'b'.repeat(64),
    documentHash: null,
    stagehandMotorCapability: issueTestStagehandCapability({
      userId: 'user-stagehand-security',
      taskId: 'task-stagehand-security',
      attempt: 1,
      cancelEpoch: 0,
      workerId: 'worker-stagehand-security',
      leaseSnapshot: STAGEHAND_SECURITY_LEASE_SNAPSHOT,
      fenceSnapshot: STAGEHAND_SECURITY_LEASE_SNAPSHOT,
    }),
  };
}

function fakePage(): Page {
  return {
    bringToFront: async () => {},
    url: () => 'https://jobs.example.test/apply',
    evaluate: async () => ({
      fields: [{ label: 'Email sentinel@example.test', type: 'email', required: true }],
      controls: [{ label: 'Submit as Sentinel Candidate' }],
      blockers: [],
    }),
  } as unknown as Page;
}

describe('Stagehand prepare-only security boundary', () => {
  it('exposes only opaque candidate references', () => {
    const variables = stagehandVariables(item());
    const serialized = JSON.stringify(variables);
    const facts = stagehandFactsBlock(item());

    assert.equal(Object.hasOwn(variables, 'password'), false);
    for (const sentinel of [
      'SENTINEL-PASSWORD-DO-NOT-LEAK',
      'sentinel@example.test',
      '+46701234567',
      'Sentinel Candidate',
      'SENTINEL-CITY',
      '19121212-1212',
      '654321',
      'SENTINEL-TOKEN',
    ]) {
      assert.equal(serialized.includes(sentinel), false, `variables leaked ${sentinel}`);
      assert.equal(facts.includes(sentinel), false, `facts block leaked ${sentinel}`);
    }
    assert.match(serialized, /FactRef\(candidate\.email\)/);
    assert.match(serialized, /CredentialRef\(portal\.account\.password\)/);
    assert.match(serialized, /FactRef\(task\.transient\.1\)/);

    const model = stagehandDeepseekModel(item(), { url: 'http://127.0.0.1:45678/v1', authToken: 'ephemeral-loopback-token' });
    assert.equal(model.modelName, 'deepseek/deepseek/deepseek-v4-flash');
    assert.equal(model.baseURL, 'http://127.0.0.1:45678/v1');
    assert.equal(model.apiKey, 'ephemeral-loopback-token');

    assert.equal(stagehandLocalKey({ ...item(), modelGatewayAuthorized: false }), '');
  });

  it('excludes every mutating tool even for submit compatibility calls', async () => {
    let executeOptions: Record<string, unknown> | undefined;
    const stagehand = {
      init: async () => {},
      close: async () => {},
      agent: () => ({
        execute: async (options: Record<string, unknown>) => {
          executeOptions = options;
          return {
            success: true,
            completed: true,
            message: 'submitted=true SENTINEL-PASSWORD-DO-NOT-LEAK',
            actions: [{ tool: 'extract' }],
          };
        },
      }),
    } as unknown as StagehandClient;

    const result = await stagehandAssist({
      stagehand,
      page: fakePage(),
      item: item(),
      purpose: 'submit',
      provider: 'Generic',
    });

    assert.equal(result.attempted, true);
    assert.equal(result.progressed, false);
    assert.equal(result.message, 'stagehand_prepare_only');
    assert.equal(result.actions, 1);
    assert.ok(executeOptions);
    assert.ok(executeOptions.signal instanceof AbortSignal);
    assert.equal(executeOptions.useSearch, false);
    assert.deepEqual(
      new Set(executeOptions.excludeTools as string[]),
      new Set([
        'act',
        'ariaTree',
        'extract',
        'fillForm',
        'fillFormVision',
        'goto',
        'scroll',
        'keys',
        'navback',
        'screenshot',
        'click',
        'type',
        'dragAndDrop',
        'clickAndHold',
        'wait',
        'search',
      ]),
    );
    assert.match(String(executeOptions.instruction), /read-only prepare pass/i);
    assert.equal(String(executeOptions.instruction).includes('sentinel@example.test'), false);
    assert.equal(String(executeOptions.instruction).includes('Sentinel Candidate'), false);
    assert.equal(JSON.stringify(executeOptions.variables).includes('SENTINEL-PASSWORD'), false);
  });

  it('uses AbortSignal and waits for confirmed agent stop at the deadline', async () => {
    let observedSignal: AbortSignal | undefined;
    const stagehand = {
      init: async () => {},
      close: async () => {},
      agent: () => ({
        execute: async (options: Record<string, unknown>) => {
          observedSignal = options.signal as AbortSignal;
          await new Promise<void>((resolve) => observedSignal!.addEventListener('abort', () => resolve(), { once: true }));
          return { completed: false, actions: [] };
        },
      }),
    } as unknown as StagehandClient;

    const result = await stagehandAssist({
      stagehand,
      page: fakePage(),
      item: item(),
      purpose: 'prepare_form',
      provider: 'Generic',
    });

    assert.equal(observedSignal?.aborted, true);
    assert.equal(result.progressed, false);
    assert.equal(result.message, 'stagehand_prepare_aborted_confirmed');
  });

  it('quarantines the tenant profile when abort cannot be confirmed', async () => {
    let closeCalls = 0;
    const testItem = { ...item(), userId: 'unknown-state-user' };
    const stagehand = {
      init: async () => {},
      close: async () => {
        closeCalls += 1;
      },
      agent: () => ({
        execute: async () => new Promise<never>(() => {}),
      }),
    } as unknown as StagehandClient;

    const result = await stagehandAssist({
      stagehand,
      page: fakePage(),
      item: testItem,
      purpose: 'prepare_form',
      provider: 'Generic',
    });

    assert.equal(result.message, 'UNKNOWN_EXTERNAL_STATE');
    assert.equal(result.progressed, false);
    assert.equal(closeCalls, 1);
    assert.equal(
      fs.existsSync(path.join(localStagehandProfileDir(testItem), '.nexus-quarantined.json')),
      true,
    );
  });

  it('keeps the legacy full-apply result fail-closed and never reports submission', async () => {
    let executeOptions: Record<string, unknown> | undefined;
    const ownedPage = {
      url: () => 'https://jobs.example.test/apply',
      evaluate: async () => false,
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
      title: async () => 'Apply',
      goto: async () => {},
      screenshot: async () => Buffer.from(''),
    } as unknown as StagehandOwnedPage;
    const stagehand = {
      init: async () => {},
      close: async () => {},
      page: ownedPage,
      agent: () => ({
        execute: async (options: Record<string, unknown>) => {
          executeOptions = options;
          return { completed: true, actions: [{ tool: 'extract' }] };
        },
      }),
    } as unknown as StagehandClient;
    const session = { stagehand, close: async () => {} } as unknown as Session;

    const result = await runLocalStagehandOwnedPreparation({
      item: item(),
      provider: 'Generic',
      stageReport: [],
      reason: 'legacy fallback',
      session,
    });

    assert.equal(result.attempted, true);
    assert.equal(result.submitted, false);
    assert.equal(result.clickedSubmit, false);
    assert.match(String(result.reason), /^stagehand_prepare_only_/);
    assert.ok((executeOptions?.excludeTools as string[]).includes('act'));
    assert.ok((executeOptions?.excludeTools as string[]).includes('click'));
  });

  it('keeps compatibility action/verification helpers inert', async () => {
    let evaluated = false;
    const page = {
      evaluate: async () => {
        evaluated = true;
        throw new Error('must not evaluate');
      },
    } as unknown as StagehandOwnedPage;

    assert.equal(await verifySubmittedStagehand(page, 'https://jobs.example.test/apply'), false);
    assert.equal(await dismissCookieBanner(page), false);
    assert.equal(evaluated, false);
  });

  it('omits screenshots/DOM text and removes query secrets from diagnostics', async () => {
    let screenshotCalled = false;
    const page = {
      url: () => 'https://jobs.example.test/apply?token=SENTINEL-TOKEN#secret',
      title: async () => 'Sentinel Candidate',
      evaluate: async () => ({ total: 2, required: 1, invalid: 0, byType: { email: 1, password: 1 } }),
      screenshot: async () => {
        screenshotCalled = true;
        return Buffer.from('SENTINEL-PASSWORD');
      },
    } as unknown as StagehandOwnedPage;

    const capture = await captureStagehand(page, {
      rawDom: 'sentinel@example.test SENTINEL-PASSWORD',
      nested: { otp: '654321' },
      count: 3,
    });

    assert.equal(capture.url, 'https://jobs.example.test/apply');
    assert.equal(capture.rawDom, '[REDACTED_TEXT]');
    assert.deepEqual(capture.nested, { otp: '[REDACTED_TEXT]' });
    assert.equal(capture.count, 3);
    assert.equal(capture.domTextOmitted, true);
    assert.equal(capture.screenshotOmitted, true);
    assert.equal(screenshotCalled, false);
    assert.equal(JSON.stringify(capture).includes('SENTINEL'), false);
    assert.equal(JSON.stringify(capture).includes('654321'), false);
  });

  it('source contains no unsafe Chromium flags or direct Stagehand action calls', () => {
    const source = fs.readFileSync(new URL('./stagehand.ts', import.meta.url), 'utf8');
    assert.equal(source.includes('ignoreHTTPSErrors: true'), false);
    assert.equal(source.includes("'--no-sandbox'"), false);
    assert.equal(source.includes('chromiumSandbox: true'), true);
    assert.equal(source.includes('.act('), false);
    assert.equal(source.includes('.click();'), false);
    assert.equal(source.includes('process.env.STAGEHAND_LLM_API_KEY'), false);
  });
});
