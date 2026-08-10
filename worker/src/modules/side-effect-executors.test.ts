import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AutonomyPolicy } from './autonomy-policy.js';
import type { QueueItem } from './types.js';
import { acceptRequiredPortalTerms } from './terms-handler.js';
import { isAccountOnlyActionLabel, submitAuthForm } from './submit-auth.js';
import { fillRemainingAuthFields, splitName } from './form-filler.js';

function policy(rights: Partial<AutonomyPolicy['consents']> = {}): AutonomyPolicy {
  return {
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
      cv_upload: '',
      terms_accept: '',
      ...rights,
    },
  };
}

function item(autonomyPolicy: AutonomyPolicy): QueueItem {
  return {
    jobKey: 'job-1',
    userId: 'user-1',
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
    applyAccount: { email: 'candidate@example.com', password: 'secret', autoCreate: true },
    autonomyPolicy,
  };
}

describe('host side-effect executors', () => {
  it('does not touch an account form without a PORTAL_ACCOUNT_CREATE broker/grant', async () => {
    let pageTouched = false;
    const page = new Proxy({}, {
      get() {
        pageTouched = true;
        throw new Error('page must not be touched');
      },
    });
    const result = await submitAuthForm(
      page as never,
      item(policy({ portal_account_create: 'nexus-autonomy-v1' })),
      'create',
    );
    assert.deepEqual(result, { ok: false, detail: 'portal_account_create_grant_required' });
    assert.equal(pageTouched, false);
  });

  it('never treats a combined account-and-application button as account-only', () => {
    assert.equal(isAccountOnlyActionLabel('Skapa konto'), true);
    assert.equal(isAccountOnlyActionLabel('Create account'), true);
    assert.equal(isAccountOnlyActionLabel('Registrera och ansök'), false);
    assert.equal(isAccountOnlyActionLabel('Create account and apply now'), false);
    assert.equal(isAccountOnlyActionLabel('Submit application'), false);
  });

  it('does not check required terms when grant issuance fails', async () => {
    let checked = 0;
    const requestedGrants: Record<string, unknown>[] = [];
    const box = {
      evaluate: async () => ({
        checked: false,
        disabled: false,
        required: true,
        label: 'Jag accepterar portalens villkor',
        termsUrl: 'https://jobs.example.com/terms',
        hasLinkedDocument: true,
      }),
      check: async () => { checked++; },
      uncheck: async () => {},
    };
    const page = {
      url: () => 'https://jobs.example.com/form',
      frames: () => [],
      mainFrame: () => null,
      $$: async () => [box],
      context: () => ({
        newPage: async () => ({
          goto: async () => ({
            url: () => 'https://jobs.example.com/terms',
            ok: () => true,
            allHeaders: async () => ({ 'content-length': '18' }),
            body: async () => Buffer.from('versioned terms v1'),
          }),
          close: async () => {},
        }),
      }),
    };
    globalThis.fetch = async (_url, init) => {
      requestedGrants.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ success: true, ok: false, reason: 'GRANT_REJECTED' }, { status: 409 });
    };
    const accepted = await acceptRequiredPortalTerms({
      page: page as never,
      item: item(policy({ terms_accept: 'nexus-autonomy-v1' })),
      broker: { authorizeNetworkRequest: async () => 'ALLOW' } as never,
    });
    assert.equal(accepted, 0);
    assert.equal(checked, 0);
    assert.equal(
      requestedGrants[0]?.termsDocumentHash,
      createHash('sha256').update('versioned terms v1').digest('hex'),
    );
  });

  it('autonomously checks required versioned terms after a one-shot host grant', async () => {
    let checked = 0;
    let completed = false;
    const now = Date.now();
    const grant = {
      token: 'terms-token',
      kind: 'TERMS_ACCEPT',
      grantId: 'terms-grant',
      userId: 'user-1',
      jobKey: 'job-1',
      taskId: 'task-1',
      attempt: 1,
      workerId: 'worker-1',
      leaseSnapshot: 'lease-snapshot',
      fenceSnapshot: 'fence-token',
      fenceGeneration: 1,
      cancelEpoch: 0,
      policyHash: 'a'.repeat(64),
      factHash: 'b'.repeat(64),
      jobHash: 'c'.repeat(64),
      documentHash: 'd'.repeat(64),
      snapshotHash: 'e'.repeat(64),
      effectKey: 'f'.repeat(64),
      targetHash: '1'.repeat(64),
      consentVersion: 'nexus-autonomy-v1',
      origin: 'https://jobs.example.com',
      ttlMs: 45_000,
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 45_000).toISOString(),
    };
    const box = {
      evaluate: async () => ({
        checked: false,
        disabled: false,
        required: true,
        label: 'Jag accepterar portalens villkor',
        termsUrl: 'https://jobs.example.com/terms',
        hasLinkedDocument: true,
      }),
      check: async () => { checked++; },
      uncheck: async () => {},
    };
    const page = {
      url: () => 'https://jobs.example.com/form',
      frames: () => [],
      mainFrame: () => null,
      $$: async () => [box],
      context: () => ({
        newPage: async () => ({
          goto: async () => ({
            url: () => 'https://jobs.example.com/terms',
            ok: () => true,
            allHeaders: async () => ({ 'content-length': '18' }),
            body: async () => Buffer.from('versioned terms v1'),
          }),
          close: async () => {},
        }),
      }),
    };
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { action?: string };
      if (body.action === 'complete') {
        completed = true;
        return Response.json({ success: true, ok: true });
      }
      return Response.json({ success: true, ok: true, grant });
    };
    const accepted = await acceptRequiredPortalTerms({
      page: page as never,
      item: item(policy({ terms_accept: 'nexus-autonomy-v1' })),
      broker: {
        authorizeNetworkRequest: async () => 'ALLOW',
        registerGrant: () => {},
        authorize: async () => 'HOST_HANDLED',
      } as never,
    });
    assert.equal(accepted, 1);
    assert.equal(checked, 1);
    assert.equal(completed, true);
  });

  it('always removes preselected marketing without requiring a grant', async () => {
    let unchecked = 0;
    const box = {
      evaluate: async () => ({
        checked: true,
        disabled: false,
        required: true,
        label: 'Ja tack till nyhetsbrev och marketing',
        termsUrl: 'https://jobs.example.com/form',
        hasLinkedDocument: false,
      }),
      check: async () => { throw new Error('marketing must never be checked'); },
      uncheck: async () => { unchecked++; },
    };
    const page = {
      url: () => 'https://jobs.example.com/form',
      frames: () => [],
      mainFrame: () => null,
      $$: async () => [box],
    };
    const accepted = await acceptRequiredPortalTerms({
      page: page as never,
      item: item(policy()),
      broker: {} as never,
    });
    assert.equal(accepted, 0);
    assert.equal(unchecked, 1);
  });

  it('never turns an unknown required field or legal checkbox into guessed data', async () => {
    let checked = 0;
    let filled = 0;
    const legalBox = {
      evaluate: async () => ({
        visible: true,
        disabled: false,
        type: 'checkbox',
        value: '',
        required: true,
        checked: false,
        label: 'I accept the portal terms',
      }),
      check: async () => { checked++; },
      uncheck: async () => {},
    };
    const unknownField = {
      evaluate: async () => ({
        visible: true,
        disabled: false,
        type: 'text',
        value: '',
        required: true,
        checked: false,
        label: 'Favorite colour',
      }),
      fill: async () => { filled++; },
    };
    const page = {
      frames: () => [],
      mainFrame: () => null,
      $$: async () => [legalBox, unknownField],
    };
    assert.equal(await fillRemainingAuthFields(page as never, {
      email: 'candidate@example.com',
      fullName: 'Verified Name',
      phone: '+46700000000',
    }), 0);
    assert.equal(checked, 0);
    assert.equal(filled, 0);
  });

  it('does not infer a candidate name from the email local-part', () => {
    assert.deepEqual(splitName(undefined, 'jane.doe@example.com'), {
      fullName: '',
      firstName: '',
      lastName: '',
    });
  });
});
