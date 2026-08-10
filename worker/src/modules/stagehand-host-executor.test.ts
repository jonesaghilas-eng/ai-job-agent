process.env.STAGEHAND_ENABLED = 'true';
process.env.STAGEHAND_PILOT = 'true';
process.env.STAGEHAND_PILOT_VERSION = '2025-1';

import { describe, it, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { Page, Locator, ElementHandle } from 'playwright';
import { executeStagehandFallback } from './stagehand.js';
import { BrowserActionBroker, type ProposedBrowserAction } from './browser-action-broker.js';
import { issueTestStagehandCapability } from '../../../lib/engine-capability-test-helpers.js';
import type { QueueItem, StagehandClient, StagehandObserveResult, FilledField, FieldAnswer, MissingField } from './types.js';

const publicResolver = async () => [{ address: '93.184.216.34', family: 4 }];

class RecordingBroker extends BrowserActionBroker {
  calls: ProposedBrowserAction[] = [];
  constructor(args: ConstructorParameters<typeof BrowserActionBroker>[0]) {
    super(args);
  }

  async authorize(action: ProposedBrowserAction): Promise<import('./browser-action-broker.js').BrowserActionDecision> {
    this.calls.push(action);
    return super.authorize(action);
  }
}

class MockLocator {
  selector?: string;
  calls: { method: string; args: unknown[] }[] = [];
  tag = 'input';
  inputType = 'text';
  insideForm = false;
  isFormSubmit = false;
  hasStepIndicator = false;
  matchedCount = 1;
  checked = false;
  currentValue = '';

  first(): this { return this; }

  async count(): Promise<number> { return this.matchedCount; }

  async evaluate<T = unknown, A = unknown>(_fn: string | ((arg: A) => T | Promise<T>), _arg?: A): Promise<T> {
    void _fn;
    void _arg;
    return {
      tag: this.tag,
      inputType: this.inputType,
      name: 'field_name',
      id: 'field_id',
      text: 'Field label',
      insideForm: this.insideForm,
      isFormSubmit: this.isFormSubmit,
      hasPassword: false,
      hasEmail: false,
      hasApplicationControl: false,
      hasVerificationControl: false,
      hasStepIndicator: this.hasStepIndicator,
    } as unknown as T;
  }

  async scrollIntoViewIfNeeded(_opts?: { timeout?: number }): Promise<void> {
    this.calls.push({ method: 'scrollIntoViewIfNeeded', args: [_opts] });
  }

  async fill(value: string, _opts?: { timeout?: number }): Promise<void> {
    this.calls.push({ method: 'fill', args: [value, _opts] });
    this.currentValue = value;
  }

  async inputValue(_opts?: { timeout?: number }): Promise<string> {
    this.calls.push({ method: 'inputValue', args: [_opts] });
    return this.currentValue;
  }

  async click(_opts?: { timeout?: number }): Promise<void> {
    this.calls.push({ method: 'click', args: [_opts] });
  }

  async selectOption(value: unknown, _opts?: { timeout?: number }): Promise<void> {
    this.calls.push({ method: 'selectOption', args: [value, _opts] });
    this.currentValue = Array.isArray(value) ? value.join(', ') : String(value);
  }

  async check(_opts?: { timeout?: number }): Promise<void> {
    this.calls.push({ method: 'check', args: [_opts] });
    this.checked = true;
    this.currentValue = 'true';
  }

  async uncheck(_opts?: { timeout?: number }): Promise<void> {
    this.calls.push({ method: 'uncheck', args: [_opts] });
    this.checked = false;
    this.currentValue = 'false';
  }

  async isChecked(): Promise<boolean> { return this.checked; }

  async elementHandle(): Promise<ElementHandle | null> {
    this.calls.push({ method: 'elementHandle', args: [] });
    return {} as ElementHandle;
  }
}

class MockPage {
  _url = 'https://example.com/form';
  roots: MockLocator[] = [];
  gotoCalls: unknown[][] = [];

  url(): string { return this._url; }

  locator(selector: string): Locator {
    const existing = this.roots.find((r) => r.selector === selector);
    if (existing) return existing as unknown as Locator;
    const loc = new MockLocator();
    loc.selector = selector;
    this.roots.push(loc);
    return loc as unknown as Locator;
  }

  async goto(url: string, opts?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeout?: number }): Promise<void> {
    this.gotoCalls.push([url, opts]);
    this._url = url;
  }
}

function makeItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    jobKey: 'job-1',
    applyUrl: 'https://example.com/form',
    title: 'Job',
    company: 'Company',
    userId: 'user-1',
    modelGatewayAuthorized: true,
    autoSubmit: false,
    applyAccount: {
      name: 'anna svensson',
      email: 'anna@example.com',
      phone: '+46701234567',
      password: 'secret123',
    },
    applyProfile: { city: 'Stockholm' },
    stagehandMotorCapability: issueTestStagehandCapability({ userId: 'user-1' }),
    ...overrides,
  } as QueueItem;
}

function makeStagehand(actions: StagehandObserveResult[]): StagehandClient {
  return {
    init: async () => {},
    close: async () => {},
    observe: async () => actions,
    act: async () => ({ success: true, message: '', actionDescription: '', actions: [] }),
    agent: () => ({ execute: async () => ({ success: false, completed: false, message: '', actions: [] }) }),
  } as StagehandClient;
}

describe('executeStagehandFallback', () => {
  let broker: RecordingBroker;
  let savedPrivate: string | undefined;
  let savedPublic: string | undefined;

  before(() => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    savedPrivate = process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
    savedPublic = process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
    process.env.NEXUS_CAPABILITY_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    process.env.NEXUS_CAPABILITY_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  });

  after(() => {
    if (savedPrivate === undefined) delete process.env.NEXUS_CAPABILITY_PRIVATE_KEY;
    else process.env.NEXUS_CAPABILITY_PRIVATE_KEY = savedPrivate;
    if (savedPublic === undefined) delete process.env.NEXUS_CAPABILITY_PUBLIC_KEY;
    else process.env.NEXUS_CAPABILITY_PUBLIC_KEY = savedPublic;
  });

  beforeEach(() => {
    broker = new RecordingBroker({
      applyUrl: 'https://example.com/form',
      userId: 'user-1',
      jobKey: 'job-1',
      resolver: publicResolver,
    });
  });

  it('parses an action, substitutes a %variableName% placeholder, and authorizes the FILL through the broker', async () => {
    const page = new MockPage();
    const actions: StagehandObserveResult[] = [
      { selector: '#name', method: 'fill', description: 'Full name', arguments: ['%fullName%'] },
    ];
    const item = makeItem();
    const answers: FieldAnswer[] = [];
    const missing: MissingField[] = [{ label: 'Full name', reason: 'required_empty', required: true }];

    const result = await executeStagehandFallback({
      stagehand: makeStagehand(actions),
      page: page as unknown as Page,
      item,
      broker,
      missing,
      answers,
      provider: 'test',
      purpose: 'fill_missing',
    });

    assert.equal(result.progressed, true);
    assert.equal(result.filled.length, 1);
    const filled = result.filled[0] as FilledField;
    assert.equal(filled.label, 'Full name');
    assert.equal(filled.value, 'Anna Svensson');
    assert.equal(filled.domName, 'field_name');
    assert.equal(filled.domId, 'field_id');
    assert.equal(filled.sourceKind, 'VERIFIED_FACT');

    const loc = page.locator('#name') as unknown as MockLocator;
    const fillCall = loc.calls.find((c) => c.method === 'fill');
    assert.ok(fillCall);
    assert.equal(fillCall?.args[0], 'Anna Svensson');

    const auth = broker.calls.find((c) => c.kind === 'FILL');
    assert.ok(auth);
    assert.equal(auth?.valueRef, 'FactRef(candidate.fullName)');
  });

  it('skips an action whose variable placeholder cannot be resolved', async () => {
    const page = new MockPage();
    const actions: StagehandObserveResult[] = [
      { selector: '#name', method: 'fill', description: 'Full name', arguments: ['%unknownVariable%'] },
    ];
    const item = makeItem();

    const result = await executeStagehandFallback({
      stagehand: makeStagehand(actions),
      page: page as unknown as Page,
      item,
      broker,
      missing: [{ label: 'Full name', reason: 'required_empty', required: true }],
      answers: [],
      provider: 'test',
      purpose: 'fill_missing',
    });

    assert.equal(result.progressed, false);
    assert.equal(result.filled.length, 0);
    const loc = page.locator('#name') as unknown as MockLocator;
    const fillCall = loc.calls.find((c) => c.method === 'fill');
    assert.equal(fillCall, undefined);
    const auth = broker.calls.find((c) => c.kind === 'FILL' && c.valueRef === 'FactRef(candidate.fullName)');
    assert.equal(auth, undefined);
  });

  it('authorizes and executes a CLICK for a next/continue control', async () => {
    const page = new MockPage();
    const actions: StagehandObserveResult[] = [
      { selector: '#next', method: 'click', description: 'Continue to next step', arguments: [] },
    ];
    const item = makeItem();
    const loc = page.locator('#next') as unknown as MockLocator;
    loc.tag = 'button';
    loc.inputType = 'button';

    const result = await executeStagehandFallback({
      stagehand: makeStagehand(actions),
      page: page as unknown as Page,
      item,
      broker,
      missing: [],
      answers: [],
      provider: 'test',
      purpose: 'advance',
    });

    assert.equal(result.progressed, true);
    assert.equal(loc.calls.some((c) => c.method === 'click'), true);

    const auth = broker.calls.find((c) => c.kind === 'CLICK');
    assert.ok(auth);
    assert.equal(auth?.purpose, 'NEXT_STEP');
  });

  it('never authorizes a final-submit proposal', async () => {
    const page = new MockPage();
    const actions: StagehandObserveResult[] = [
      { selector: '#submit', method: 'click', description: 'Submit application', arguments: [] },
    ];
    const item = makeItem({ autoSubmit: true, autonomyPolicy: { consents: { submit: 'nexus-autonomy-v1' } } as QueueItem['autonomyPolicy'] });
    const loc = page.locator('#submit') as unknown as MockLocator;
    loc.tag = 'button';
    loc.inputType = 'submit';

    const result = await executeStagehandFallback({
      stagehand: makeStagehand(actions),
      page: page as unknown as Page,
      item,
      broker,
      missing: [],
      answers: [],
      provider: 'test',
      purpose: 'submit',
    });

    assert.equal(result.progressed, false);
    assert.equal(loc.calls.some((c) => c.method === 'click'), false);
    const auth = broker.calls.find((c) => c.kind === 'FINAL_SUBMIT' || c.kind === 'CLICK');
    assert.equal(auth, undefined);
  });

  it('authorizes and executes a NAVIGATE proposal', async () => {
    const page = new MockPage();
    const actions: StagehandObserveResult[] = [
      { selector: 'body', method: 'goto', description: 'Go to next page', arguments: ['https://example.com/next'] },
    ];
    const item = makeItem();

    const result = await executeStagehandFallback({
      stagehand: makeStagehand(actions),
      page: page as unknown as Page,
      item,
      broker,
      missing: [],
      answers: [],
      provider: 'test',
      purpose: 'advance',
    });

    assert.equal(result.progressed, true);
    assert.equal(page.gotoCalls.length, 1);
    assert.equal(page.gotoCalls[0][0], 'https://example.com/next');

    const auth = broker.calls.find((c) => c.kind === 'NAVIGATE');
    assert.ok(auth);
    assert.equal(auth?.url, 'https://example.com/next');
  });

  it('rejects HOST_HANDLED fills and leaves them for the host executors', async () => {
    const page = new MockPage();
    const actions: StagehandObserveResult[] = [
      { selector: '#password', method: 'fill', description: 'Password', arguments: ['%portalCredential%'] },
    ];
    const item = makeItem();
    const loc = page.locator('#password') as unknown as MockLocator;
    loc.inputType = 'password';

    const result = await executeStagehandFallback({
      stagehand: makeStagehand(actions),
      page: page as unknown as Page,
      item,
      broker,
      missing: [{ label: 'Password', reason: 'required_empty', required: true }],
      answers: [],
      provider: 'test',
      purpose: 'fill_missing',
    });

    // Stagehand is prepare-only; HOST_HANDLED is reserved for the dedicated host
    // executors, so the fill must not be executed here.
    assert.equal(result.filled.length, 0);
    assert.equal(loc.calls.some((c) => c.method === 'fill'), false);
    const auth = broker.calls.find((c) => c.kind === 'FILL');
    assert.ok(auth);
    assert.equal(auth?.valueRef, 'CredentialRef(portal.account.password)');
  });
});
