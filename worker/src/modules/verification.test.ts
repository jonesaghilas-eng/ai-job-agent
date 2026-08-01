import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import type { BrowserActionBroker } from './browser-action-broker.js';
import type { QueueItem } from './types.js';
import {
  isEmailVerifiedPage,
  isEmailVerificationNeededPage,
  resumeEmailVerification,
} from './verification.js';

const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;

let testTime = 0;

function fakePage(overrides: {
  url?: string;
  body?: string;
} = {}): Page & { setTime: (ms: number) => void; setBody: (b: string) => void; setUrl: (u: string) => void } {
  let url = overrides.url ?? 'about:blank';
  let body = overrides.body ?? '';
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
  const page = {
    url: () => url,
    goto: async (u: string) => { url = u; },
    waitForLoadState: async () => {},
    waitForTimeout: async (ms: number) => {
      // Fast-forward the stubbed clock so the 30s evidence loop exits quickly.
      testTime += ms + 1;
    },
    locator: () => ({
      innerText: async () => body,
    }),
    on: (event: string, handler: (...args: unknown[]) => void) => {
      listeners[event] = listeners[event] ?? [];
      listeners[event].push(handler);
    },
    off: () => {},
    removeListener: () => {},
    setTime: (ms: number) => { testTime = ms; },
    setBody: (b: string) => { body = b; },
    setUrl: (u: string) => { url = u; },
  } as unknown as Page & { setTime: (ms: number) => void; setBody: (b: string) => void; setUrl: (u: string) => void };
  return page;
}

function fakeBroker(decision: 'ALLOW' | 'DENY' = 'ALLOW'): BrowserActionBroker {
  return {
    authorizeNavigation: async () => decision,
  } as unknown as BrowserActionBroker;
}

function queueItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    userId: 'user-1',
    applyTaskId: 'task-1',
    jobKey: 'job-1',
    applyUrl: 'https://example.com/apply',
    title: 'Engineer',
    company: 'Example',
    attemptCount: 1,
    workerId: 'worker-1',
    ...overrides,
  } as QueueItem;
}

describe('email verification page detection', () => {
  it('detects Teamtailor email verification needed page', () => {
    assert.equal(
      isEmailVerificationNeededPage(
        'https://careers.example.com/email_verification_needed',
        'We have sent you an email. Please click the verification link to continue.',
      ),
      true,
    );
    assert.equal(
      isEmailVerificationNeededPage(
        'https://careers.example.com/apply',
        'Vi har skickat ett mejl till dig med en verifieringslänk. Klicka på länken i mejlet.',
      ),
      true,
    );
  });

  it('detects Swedish application received confirmation', () => {
    assert.equal(
      isEmailVerifiedPage(
        'https://careers.example.com/thanks',
        'Tack för din ansökan! Vi har mottagit den och återkommer.',
      ),
      true,
    );
    assert.equal(
      isEmailVerifiedPage(
        'https://careers.example.com/applications/123/thanks',
        'Vi har tagit emot din ansökan.',
      ),
      true,
    );
  });

  it('does not mark a generic login page as verified', () => {
    assert.equal(
      isEmailVerifiedPage(
        'https://athleticwork.teamtailor.com/connect/login',
        'Logga in för att fortsätta. E-post Lösenord.',
      ),
      false,
    );
  });
});

describe('resumeEmailVerification', () => {
  let requests: { path: string; body: Record<string, unknown> }[] = [];

  beforeEach(() => {
    requests = [];
    testTime = originalDateNow();
    Date.now = () => testTime;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).replace('http://localhost:3210', '');
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(String(init?.body ?? '{}')); } catch { /* ignore */ }
      requests.push({ path, body });

      if (path === '/api/worker/verify-email') {
        return Response.json({ success: true, ok: true, intentId: 'intent-1' });
      }
      if (path === '/api/worker/gmail-confirmations') {
        return Response.json({ success: true, sweep: { verified: 1, checked: 1, matched: 1 } });
      }
      return Response.json({ success: true });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Date.now = originalDateNow;
  });

  it('completes verification when the magic link lands on a confirmation page', async () => {
    const page = fakePage({
      url: 'https://careers.example.com/thanks?job=engineer',
      body: 'Tack för din ansökan! Vi har mottagit den.',
    });
    page.setTime(originalDateNow());

    await resumeEmailVerification({
      item: queueItem({
        transientAnswers: { magicLink: 'https://careers.example.com/verify?token=abc' },
      }),
      page,
      broker: fakeBroker(),
      provider: 'teamtailor',
    });

    const verifyCall = requests.find((r) => r.path === '/api/worker/verify-email');
    assert.ok(verifyCall, 'verify-email should be called for a confirmed page');
    assert.equal(verifyCall!.body.jobKey, 'job-1');
    assert.equal(verifyCall!.body.magicLink, 'https://careers.example.com/verify?token=abc');
  });

  it('triggers the Gmail receipt fallback when the magic link redirects to login', async () => {
    const page = fakePage({
      url: 'https://athleticwork.teamtailor.com/connect/login',
      body: 'Logga in för att fortsätta.',
    });
    page.setTime(originalDateNow());

    await resumeEmailVerification({
      item: queueItem({
        userId: 'user-1',
        transientAnswers: { magicLink: 'https://athleticwork.teamtailor.com/verify?token=expired' },
      }),
      page,
      broker: fakeBroker(),
      provider: 'teamtailor',
    });

    const gmailCall = requests.find((r) => r.path === '/api/worker/gmail-confirmations');
    assert.ok(gmailCall, 'gmail-confirmations fallback should be called');
    assert.equal(gmailCall!.body.userId, 'user-1');
    assert.equal(gmailCall!.body.jobKey, 'job-1');

    const updateCall = requests.find((r) => r.path === '/api/worker/apply-tasks/update');
    assert.equal(updateCall?.body.status, 'SUBMITTED_VERIFIED');
    assert.equal(updateCall?.body.phase, 'VERIFIED_BY_GMAIL_CONFIRMATION');
  });
});
