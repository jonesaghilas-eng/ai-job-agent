import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { classifyPage } from './form-extractor.js';
import type { Page } from 'playwright';

function makeMockPage(options: {
  url?: string;
  title?: string;
  body?: string;
  captcha?: boolean;
  fillable?: number;
  password?: number;
}) {
  const url = options.url ?? 'http://localhost:3999/apply';
  const title = options.title ?? 'Apply';
  const body = options.body ?? 'Apply for this job';
  const captcha = options.captcha ?? false;
  const fillable = options.fillable ?? 0;
  const password = options.password ?? 0;

  const mockPage: Page = {
    url: () => url,
    title: async () => title,
    locator: (selector: string) => {
      if (selector === 'body') {
        return { innerText: async () => body };
      }
      if (
        selector ===
        'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .g-recaptcha, [data-sitekey], .captcha, [data-inject-captcha]'
      ) {
        return { count: async () => (captcha ? 1 : 0) };
      }
      if (selector === 'text=/captcha|robot/i') {
        return { count: async () => (captcha ? 1 : 0) };
      }
      if (selector === 'input[type=password]:visible') {
        return { count: async () => password };
      }
      if (
        selector ===
        'input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, select, [contenteditable="true"]'
      ) {
        return { count: async () => fillable };
      }
      return { count: async () => 0 };
    },
    frames: () => [mockPage],
    mainFrame: () => mockPage,
  } as unknown as Page;

  return mockPage;
}

describe('form-extractor classifyPage', () => {
  it('detects a captcha placeholder and classifies the page as captcha', async () => {
    const page = makeMockPage({ captcha: true, body: 'Security check required [CAPTCHA placeholder]' });
    const classification = await classifyPage(page);
    assert.strictEqual(classification.pageKind, 'captcha');
    assert.ok(classification.blockers.includes('captcha'));
  });

  it('classifies a normal form page with fillable fields', async () => {
    const page = makeMockPage({ fillable: 6, body: 'First name Last name Email' });
    const classification = await classifyPage(page);
    assert.strictEqual(classification.pageKind, 'form');
    assert.strictEqual(classification.blockers.length, 0);
  });
});
