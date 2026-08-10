import { describe, it } from 'node:test';
import assert from 'node:assert';
import { reconcileRadiosAndConsent } from './form-filler.js';
import type { Page } from 'playwright';

describe('reconcileRadiosAndConsent', () => {
  it('builds id selectors with a Node-safe escape helper, not the browser CSS global', async () => {
    const selectors: string[] = [];

    const locator = {
      count: async () => 1,
      isChecked: async () => true,
      evaluate: async () => 'radio',
      first: () => locator,
    };

    const fakePage = {
      evaluate: async (fn: string | ((...args: unknown[]) => unknown)) => {
        // The real function contains browser globals (document, CSS) and must
        // not be executed in the Node test runtime.  The real Playwright
        // serializes and runs it in the browser; here we just resolve.
        if (typeof fn === 'string') {
          return undefined;
        }
        return undefined;
      },
      locator: (selector: string) => {
        selectors.push(selector);
        return locator;
      },
    };

    await reconcileRadiosAndConsent(fakePage as unknown as Page, [
      { label: 'Consent', value: 'true', domId: 'some:id', name: 'consent' },
    ]);

    // The id contains a colon, which must be escaped.  Using CSS.escape would
    // fail in Node with `ReferenceError: CSS is not defined`, so this is a
    // regression test for the Node-safe helper.
    assert.ok(selectors.includes('#some\\:id'), `expected escaped id selector, got: ${selectors.join(', ')}`);
  });
});
