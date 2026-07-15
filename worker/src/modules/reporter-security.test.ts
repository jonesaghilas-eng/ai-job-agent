import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { capture, redactDiagnosticString, sanitizeDiagnosticValue } from './reporter.js';

describe('diagnostic privacy boundary', () => {
  it('redacts secrets, contact data, identifiers and URL capabilities', () => {
    const value = redactDiagnosticString(
      'email zina@example.com password=hunter2 otp=123456 token=abcdefghijklmnopqrstuvwxyz0123456789 '
      + 'https://portal.example/apply?magic=secret#token and 19800101-1234 +46 70 123 45 67',
    );
    assert.doesNotMatch(value, /zina@example\.com|hunter2|123456|abcdefghijklmnopqrstuvwxyz0123456789|magic=secret|19800101-1234|70 123 45 67/);
    assert.match(value, /https:\/\/portal\.example\/apply/);
  });

  it('redacts sensitive object keys recursively', () => {
    const value = sanitizeDiagnosticValue({
      safe: 'visible',
      nested: { apiKey: 'sentinel-model-key', password: 'sentinel-password' },
    }) as Record<string, unknown>;
    assert.equal(value.safe, 'visible');
    assert.deepEqual(value.nested, { apiKey: '[REDACTED]', password: '[REDACTED]' });
  });

  it('never reads DOM text or takes a screenshot', async () => {
    let domRead = false;
    let screenshotTaken = false;
    const page = {
      url: () => 'https://portal.example/apply?otp=123456',
      locator: () => {
        domRead = true;
        throw new Error('DOM must not be read');
      },
      screenshot: async () => {
        screenshotTaken = true;
        return Buffer.from('sentinel-password');
      },
    } as unknown as Page;
    const result = await capture(page, { token: 'sentinel-token', note: 'zina@example.com' });
    assert.equal(domRead, false);
    assert.equal(screenshotTaken, false);
    assert.equal(result.url, 'https://portal.example/apply');
    assert.equal(result.token, '[REDACTED]');
    assert.equal(result.note, '[REDACTED_EMAIL]');
    assert.equal(result.domTextOmitted, true);
    assert.equal(result.screenshotOmitted, true);
  });
});
