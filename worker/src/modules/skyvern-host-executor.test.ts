import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright';
import { BrowserActionBroker } from './browser-action-broker.js';
import { executeSkyvernProposals } from './skyvern.js';
import type { QueueItem } from './types.js';

class MockLocator {
  value = '';
  selected = '';
  first(): this { return this; }
  async scrollIntoViewIfNeeded(): Promise<void> {}
  async fill(value: string): Promise<void> { this.value = value; }
  async inputValue(): Promise<string> { return this.value; }
  async selectOption(option: string | { label?: string }): Promise<void> {
    this.selected = typeof option === 'string' ? option : option.label ?? '';
  }
  async elementHandle(): Promise<null> { return null; }
}

class MockPage {
  locators = new Map<string, MockLocator>();
  url(): string { return 'https://jobs.example.com/apply'; }
  locator(selector: string): Locator {
    let locator = this.locators.get(selector);
    if (!locator) {
      locator = new MockLocator();
      this.locators.set(selector, locator);
    }
    return locator as unknown as Locator;
  }
}

const item: QueueItem = {
  jobKey: 'job-skyvern-host',
  applyUrl: 'https://jobs.example.com/apply',
  title: 'Butikssäljare',
  company: 'Example AB',
  applyAccount: { name: 'Anna Svensson', email: 'anna@example.com' },
  applyProfile: { city: 'Stockholm' },
};

describe('Skyvern host proposal executor', () => {
  it('resolves only opaque verified references and never executes clicks', async () => {
    const page = new MockPage();
    const broker = new BrowserActionBroker({
      applyUrl: item.applyUrl,
      jobKey: item.jobKey,
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const result = await executeSkyvernProposals({
      page: page as unknown as Page,
      item,
      broker,
      proposals: [
        { actionType: 'INPUT_TEXT', selector: '#email', valueRef: 'FactRef(candidate.email)', fieldType: 'email' },
        { actionType: 'INPUT_TEXT', selector: '#invented', valueRef: 'invented value', fieldType: 'text' },
        { actionType: 'CLICK', selector: '#submit', isFormSubmit: true },
      ],
    });

    assert.equal(result.progressed, true);
    assert.equal(result.filled, 1);
    assert.equal(page.locators.get('#email')?.value, 'anna@example.com');
    assert.equal(page.locators.get('#invented'), undefined);
    assert.equal(page.locators.get('#submit'), undefined);
    assert.equal(result.fields[0]?.sourceId, 'candidate.email');
  });

  it('blocks legal/marketing proposals even when they contain a valid FactRef', async () => {
    const page = new MockPage();
    const broker = new BrowserActionBroker({
      applyUrl: item.applyUrl,
      jobKey: item.jobKey,
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const result = await executeSkyvernProposals({
      page: page as unknown as Page,
      item,
      broker,
      proposals: [{
        actionType: 'SELECT_OPTION',
        selector: '#marketing',
        valueRef: 'FactRef(candidate.profile.city)',
        policyBlocked: true,
      }],
    });
    assert.equal(result.progressed, false);
    assert.equal(page.locators.size, 0);
  });
});
