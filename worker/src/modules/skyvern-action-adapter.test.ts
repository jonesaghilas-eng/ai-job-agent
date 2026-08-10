import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserActionBroker } from './browser-action-broker.js';
import { startSkyvernActionAdapter } from './skyvern-action-adapter.js';

const publicResolver = async () => [{ address: '93.184.216.34', family: 4 }];

describe('Skyvern action interception', () => {
  it('fails closed and never lets Skyvern submit or type candidate data', async () => {
    const broker = new BrowserActionBroker({
      applyUrl: 'https://jobs.example.com/apply',
      jobKey: 'job-skyvern',
      resolver: publicResolver,
    });
    const adapter = await startSkyvernActionAdapter({ broker, jobKey: 'job-skyvern' });
    const authorize = async (proposal: Record<string, unknown>, auth = adapter.authToken) => {
      const response = await fetch(`${adapter.url}/v1/authorize`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ nonce: adapter.nonce, ...proposal }),
      });
      return { response, body: await response.json().catch(() => ({})) as { decision?: string } };
    };

    try {
      assert.equal((await authorize({
        actionType: 'CLICK',
        currentUrl: 'https://jobs.example.com/apply',
        description: 'Submit application',
        isFormSubmit: true,
      })).body.decision, 'DENY');
      assert.equal((await authorize({
        actionType: 'CLICK',
        currentUrl: 'https://jobs.example.com/apply',
        description: 'Continue',
        isFormSubmit: false,
      })).body.decision, 'DENY', 'prepare-only Skyvern may never execute an ambiguously labelled click');
      assert.equal((await authorize({
        actionType: 'SCROLL',
        currentUrl: 'https://jobs.example.com/apply',
      })).body.decision, 'ALLOW');
      assert.equal((await authorize({
        actionType: 'INPUT_TEXT',
        currentUrl: 'https://jobs.example.com/apply',
        fieldType: 'password',
        description: 'hunter2-sentinel',
        selector: '#password',
        valueRef: 'CredentialRef(portal.account.password)',
      })).body.decision, 'HOST_HANDLED');
      assert.equal((await authorize({
        actionType: 'INPUT_TEXT',
        currentUrl: 'https://jobs.example.com/apply',
        fieldType: 'text',
        selector: '#name',
        valueRef: 'invented candidate value',
      })).body.decision, 'DENY');
      assert.equal((await authorize({
        actionType: 'UPLOAD_FILE',
        currentUrl: 'https://jobs.example.com/apply',
      })).body.decision, 'HOST_HANDLED');
      assert.equal((await authorize({ actionType: 'KEYPRESS' })).body.decision, 'DENY');

      const unauthorized = await authorize({ actionType: 'SCROLL' }, 'wrong-token');
      assert.equal(unauthorized.response.status, 401);

      assert.equal(adapter.proposals.some((proposal) => proposal.description === 'hunter2-sentinel'), false);
      assert.equal(adapter.proposals.some((proposal) => proposal.description === '[REDACTED]'), true);
      assert.equal(adapter.proposals.some((proposal) => proposal.selector === '#password'), true);
    } finally {
      await adapter.stop();
    }
  });

  it('validates navigation through the origin and DNS broker', async () => {
    const broker = new BrowserActionBroker({
      applyUrl: 'https://jobs.example.com/apply',
      jobKey: 'job-navigation',
      resolver: async (hostname) => [{ address: hostname === 'jobs.example.com' ? '93.184.216.34' : '127.0.0.1', family: 4 }],
    });
    const adapter = await startSkyvernActionAdapter({ broker, jobKey: 'job-navigation' });
    try {
      const request = async (targetUrl: string) => {
        const response = await fetch(`${adapter.url}/v1/authorize`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adapter.authToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ nonce: adapter.nonce, actionType: 'GOTO_URL', targetUrl }),
        });
        return response.json() as Promise<{ decision: string }>;
      };
      assert.equal((await request('https://jobs.example.com/next')).decision, 'ALLOW');
      assert.equal((await request('http://169.254.169.254/latest/meta-data')).decision, 'DENY');
      assert.equal((await request('https://evil.example/collect')).decision, 'DENY');
    } finally {
      await adapter.stop();
    }
  });
});
