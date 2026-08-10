import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BrowserActionBroker, browserActionPolicyInternals, type LocalSideEffectGrant } from './browser-action-broker.js';

const publicResolver = async () => [{ address: '93.184.216.34', family: 4 }];

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => [key, canonical(nested)]));
  }
  return value;
}

function snapshotHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function makeGrant(overrides: Partial<LocalSideEffectGrant> = {}): LocalSideEffectGrant {
  const issuedAt = Date.now();
  const dayKey = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Stockholm', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(issuedAt));
  const base: LocalSideEffectGrant = {
    token: 'grant-token-1',
    kind: 'FINAL_SUBMIT',
    grantId: 'grant-1',
    intentId: 'intent-1',
    userId: 'user-1',
    jobKey: 'job-1',
    taskId: 'task-1',
    attempt: 2,
    workerId: 'worker-1',
    leaseSnapshot: `v1:4:${'d'.repeat(64)}`,
    fenceSnapshot: 'fence-1',
    fenceGeneration: 4,
    cancelEpoch: null,
    policyHash: 'a'.repeat(64),
    factHash: 'b'.repeat(64),
    jobHash: 'd'.repeat(64),
    documentHash: 'c'.repeat(64),
    snapshotHash: '',
    quotaReservationId: 'quota-1',
    dayKey,
    slot: 1,
    cap: 3,
    origin: 'https://jobs.example.com',
    ttlMs: 45_000,
    issuedAt,
    expiresAt: issuedAt + 45_000,
  };
  const grant = { ...base, ...overrides };
  grant.snapshotHash = snapshotHash({
    userId: grant.userId,
    jobKey: grant.jobKey,
    taskId: grant.taskId ?? null,
    attempt: grant.attempt ?? null,
    workerId: grant.workerId,
    leaseSnapshot: grant.leaseSnapshot,
    fenceSnapshot: grant.fenceSnapshot,
    fenceGeneration: grant.fenceGeneration,
    cancelEpoch: grant.cancelEpoch,
    policyHash: grant.policyHash,
    factHash: grant.factHash,
    jobHash: grant.jobHash,
    documentHash: grant.documentHash,
    origin: grant.origin,
    quota: {
      reservationId: grant.quotaReservationId,
      dayKey: grant.dayKey,
      slot: grant.slot,
      cap: grant.cap,
    },
  });
  return grant;
}

function makeGenericGrant(
  kind: 'CV_UPLOAD' | 'PORTAL_ACCOUNT_CREATE' | 'TERMS_ACCEPT' | 'EMAIL_SEND',
): LocalSideEffectGrant {
  const issuedAt = Date.now();
  const grant: LocalSideEffectGrant = {
    token: `token-${kind}`,
    kind,
    grantId: `grant-${kind}`,
    userId: 'user-1',
    jobKey: 'job-1',
    taskId: 'task-1',
    attempt: 2,
    workerId: 'worker-1',
    leaseSnapshot: `v1:4:${'d'.repeat(64)}`,
    fenceSnapshot: 'fence-1',
    fenceGeneration: 4,
    cancelEpoch: 0,
    policyHash: 'a'.repeat(64),
    factHash: 'b'.repeat(64),
    jobHash: 'd'.repeat(64),
    documentHash: 'c'.repeat(64),
    snapshotHash: '',
    effectKey: 'e'.repeat(64),
    targetHash: 'f'.repeat(64),
    consentVersion: 'nexus-autonomy-v1',
    origin: 'https://jobs.example.com',
    ttlMs: 45_000,
    issuedAt,
    expiresAt: issuedAt + 45_000,
  };
  grant.snapshotHash = snapshotHash({
    userId: grant.userId,
    jobKey: grant.jobKey,
    taskId: grant.taskId ?? null,
    attempt: grant.attempt ?? null,
    workerId: grant.workerId,
    leaseSnapshot: grant.leaseSnapshot,
    fenceSnapshot: grant.fenceSnapshot,
    fenceGeneration: grant.fenceGeneration,
    cancelEpoch: grant.cancelEpoch,
    policyHash: grant.policyHash,
    factHash: grant.factHash,
    jobHash: grant.jobHash,
    documentHash: grant.documentHash,
    origin: grant.origin,
    effect: {
      kind: grant.kind,
      effectKey: grant.effectKey,
      targetHash: grant.targetHash,
      consentVersion: grant.consentVersion,
    },
  });
  return grant;
}

describe('BrowserActionBroker', () => {
  it('blocks local schemes, metadata and private/loopback destinations', async () => {
    const broker = new BrowserActionBroker({
      applyUrl: 'https://jobs.example.com/opening/1',
      jobKey: 'job-1',
      resolver: async (hostname) => [{ address: hostname === 'jobs.example.com' ? '93.184.216.34' : '127.0.0.1', family: 4 }],
    });
    for (const url of [
      'file:///etc/passwd',
      'data:text/html,hello',
      'http://jobs.example.com/opening/1',
      'http://localhost:3210/api',
      'http://127.0.0.1:9222/json',
      'http://169.254.169.254/latest/meta-data',
      'https://evil.example.net/collect',
    ]) {
      assert.equal(await broker.authorize({ kind: 'NAVIGATE', url }), 'DENY', url);
    }
  });

  it('allows only explicit host-verified origins after DNS validation', async () => {
    const broker = new BrowserActionBroker({
      applyUrl: 'https://jobs.example.com/opening/1',
      jobKey: 'job-1',
      allowedOrigins: ['https://company.teamtailor.com/jobs/1'],
      resolver: publicResolver,
    });
    assert.equal(await broker.authorize({ kind: 'NAVIGATE', url: 'https://jobs.example.com/opening/1' }), 'ALLOW');
    assert.equal(await broker.authorize({ kind: 'NAVIGATE', url: 'https://company.teamtailor.com/jobs/1' }), 'ALLOW');
    assert.equal(await broker.authorize({ kind: 'NAVIGATE', url: 'https://career.teamtailor.com/jobs/1' }), 'ALLOW');
    assert.equal(await broker.authorize({ kind: 'NAVIGATE', url: 'https://attacker.evil.example/jobs/1' }), 'DENY');
    assert.equal(await broker.authorizeNetworkRequest('https://collector.evil.example/steal'), 'DENY');
  });

  it('uses effective-TLD+1 base domains and rejects public-suffix pivoting', async () => {
    const broker = new BrowserActionBroker({
      applyUrl: 'https://jobs.company.co.uk/opening/1',
      jobKey: 'job-1',
      resolver: publicResolver,
    });
    assert.equal(await broker.authorize({ kind: 'NAVIGATE', url: 'https://apply.company.co.uk/jobs/1' }), 'ALLOW');
    assert.equal(await broker.authorize({ kind: 'NAVIGATE', url: 'https://company.co.uk/careers/1' }), 'ALLOW');
    assert.equal(await broker.authorize({ kind: 'NAVIGATE', url: 'https://evil.co.uk/apply' }), 'DENY');
    assert.equal(await broker.authorize({ kind: 'NAVIGATE', url: 'https://attacker.company.co.uk/apply' }), 'ALLOW');
  });

  it('rejects non-test-portal http loopback origins', () => {
    assert.equal(browserActionPolicyInternals.parsePublicHttpUrl('http://127.0.0.1:4567/job'), null);
    assert.equal(browserActionPolicyInternals.parsePublicHttpUrl('http://localhost:3210/api'), null);
    // https loopback is always denied outside local mode.
    assert.equal(browserActionPolicyInternals.parsePublicHttpUrl('https://127.0.0.1:4567/job'), null);
  });

  it('host-handles secret fields and denies raw values without a FactRef', async () => {
    const broker = new BrowserActionBroker({ applyUrl: 'https://jobs.example.com', jobKey: 'job-1', resolver: publicResolver });
    const currentUrl = 'https://jobs.example.com/form';
    assert.equal(await broker.authorize({ kind: 'FILL', currentUrl, fieldType: 'password', valueRef: 'CredentialRef:portal' }), 'HOST_HANDLED');
    assert.equal(await broker.authorize({ kind: 'FILL', currentUrl, fieldType: 'text' }), 'DENY');
    assert.equal(await broker.authorize({ kind: 'FILL', currentUrl, fieldType: 'text', valueRef: 'raw-value' }), 'DENY');
    assert.equal(await broker.authorize({ kind: 'FILL', currentUrl, fieldType: 'text', valueRef: 'FactRef:fact-1' }), 'ALLOW');
  });

  it('permits only structurally bounded auth, verification and next-step form clicks', async () => {
    const broker = new BrowserActionBroker({ applyUrl: 'https://jobs.example.com', jobKey: 'job-1', resolver: publicResolver });
    const currentUrl = 'https://jobs.example.com/form';
    assert.equal(await broker.authorize({
      kind: 'CLICK',
      currentUrl,
      description: 'Log in',
      insideForm: true,
      isFormSubmit: true,
      hasPassword: true,
      hasApplicationControl: false,
      purpose: 'PORTAL_LOGIN',
    }), 'HOST_HANDLED');
    assert.equal(await broker.authorize({
      kind: 'CLICK',
      currentUrl,
      description: 'Continue',
      insideForm: true,
      isFormSubmit: true,
      hasPassword: false,
      purpose: 'PORTAL_LOGIN',
    }), 'DENY');
    assert.equal(await broker.authorize({
      kind: 'CLICK',
      currentUrl,
      description: 'Verify',
      insideForm: true,
      isFormSubmit: true,
      hasVerificationControl: true,
      purpose: 'VERIFICATION',
    }), 'HOST_HANDLED');
    assert.equal(await broker.authorize({
      kind: 'CLICK',
      currentUrl,
      description: 'Continue',
      insideForm: true,
      isFormSubmit: true,
      hasStepIndicator: false,
      purpose: 'NEXT_STEP',
    }), 'DENY');
    assert.equal(await broker.authorize({
      kind: 'CLICK',
      currentUrl,
      description: 'Continue',
      insideForm: true,
      isFormSubmit: true,
      hasStepIndicator: true,
      purpose: 'NEXT_STEP',
    }), 'ALLOW');
  });

  it('consumes a final-submit grant once and binds it to origin/task/attempt', async () => {
    const now = Date.now();
    const broker = new BrowserActionBroker({
      applyUrl: 'https://jobs.example.com/opening/1',
      userId: 'user-1',
      jobKey: 'job-1',
      taskId: 'task-1',
      attempt: 2,
      workerId: 'worker-1',
      resolver: publicResolver,
    });
    const grant = makeGrant({ issuedAt: now, expiresAt: now + 45_000 });
    broker.registerGrant(grant);
    const action = { kind: 'FINAL_SUBMIT' as const, currentUrl: 'https://jobs.example.com/form', grantToken: grant.token };
    assert.equal(await broker.authorize(action), 'ALLOW');
    assert.equal(await broker.authorize(action), 'DENY');
  });

  it('host-handles every prepare-side effect exactly once with a bound grant', async () => {
    for (const kind of ['CV_UPLOAD', 'PORTAL_ACCOUNT_CREATE', 'TERMS_ACCEPT', 'EMAIL_SEND'] as const) {
      const broker = new BrowserActionBroker({
        applyUrl: 'https://jobs.example.com/opening/1',
        userId: 'user-1',
        jobKey: 'job-1',
        taskId: 'task-1',
        attempt: 2,
        workerId: 'worker-1',
        cancelEpoch: 0,
        resolver: publicResolver,
      });
      const action = { kind, currentUrl: 'https://jobs.example.com/form', grantToken: `token-${kind}` };
      assert.equal(await broker.authorize(action), 'DENY');
      broker.registerGrant(makeGenericGrant(kind));
      assert.equal(await broker.authorize(action), 'HOST_HANDLED');
      assert.equal(await broker.authorize(action), 'DENY');
    }
  });

  it('invalidates a generic grant when the cancellation epoch changes', () => {
    const broker = new BrowserActionBroker({
      applyUrl: 'https://jobs.example.com/opening/1',
      userId: 'user-1',
      jobKey: 'job-1',
      taskId: 'task-1',
      attempt: 2,
      workerId: 'worker-1',
      cancelEpoch: 1,
      resolver: publicResolver,
    });
    assert.throws(() => broker.registerGrant(makeGenericGrant('CV_UPLOAD')), /GRANT_CANCEL_EPOCH_MISMATCH/);
  });

  it('rejects a tampered capability snapshot and quota above the product cap', () => {
    const broker = new BrowserActionBroker({
      applyUrl: 'https://jobs.example.com/opening/1',
      userId: 'user-1',
      jobKey: 'job-1',
      taskId: 'task-1',
      attempt: 2,
      workerId: 'worker-1',
      resolver: publicResolver,
    });
    const tampered = makeGrant();
    tampered.policyHash = 'd'.repeat(64);
    assert.throws(() => broker.registerGrant(tampered), /GRANT_SNAPSHOT_HASH_MISMATCH/);
    assert.throws(() => broker.registerGrant(makeGrant({ cap: 4 })), /GRANT_QUOTA_CAP_INVALID/);
    assert.throws(() => broker.registerGrant(makeGrant({ fenceGeneration: 5 })), /GRANT_FENCE_INVALID/);
  });

  it('recognizes mapped and IPv6 private addresses', () => {
    assert.equal(browserActionPolicyInternals.isBlockedIp('::1'), true);
    assert.equal(browserActionPolicyInternals.isBlockedIp('fc00::1'), true);
    assert.equal(browserActionPolicyInternals.isBlockedIp('::ffff:127.0.0.1'), true);
    assert.equal(browserActionPolicyInternals.isBlockedIp('192.0.2.1'), true);
    assert.equal(browserActionPolicyInternals.isBlockedIp('198.51.100.2'), true);
    assert.equal(browserActionPolicyInternals.isBlockedIp('203.0.113.3'), true);
    assert.equal(browserActionPolicyInternals.isBlockedIp('2001:db8::1'), true);
    assert.equal(browserActionPolicyInternals.isBlockedIp('2606:4700:4700::1111'), false);
    // Well-known IPv4/IPv6 translation prefix 64:ff9b::/96 must be allowed when
    // the embedded IPv4 is public, and blocked when it maps a private address.
    assert.equal(browserActionPolicyInternals.isBlockedIp('64:ff9b::4109:2e58'), false);
    assert.equal(browserActionPolicyInternals.isBlockedIp('64:ff9b::c0a8:0101'), true);
    assert.equal(browserActionPolicyInternals.isBlockedIp('64:ff9b:1::1'), true);
    assert.throws(
      () => new BrowserActionBroker({ applyUrl: 'https://[::1]/', jobKey: 'job-ipv6' }),
      /UNSAFE_APPLY_ORIGIN/,
    );
    assert.throws(
      () => new BrowserActionBroker({ applyUrl: 'https://[fc00::1]/', jobKey: 'job-ipv6' }),
      /UNSAFE_APPLY_ORIGIN/,
    );
  });

  it('pins a hostname to a stable public DNS answer and denies rebinding', async () => {
    let lookupCount = 0;
    const broker = new BrowserActionBroker({
      applyUrl: 'https://jobs.example.com/opening/1',
      jobKey: 'job-dns',
      resolver: async () => [{ address: lookupCount++ === 0 ? '93.184.216.34' : '127.0.0.1', family: 4 }],
    });
    assert.equal(await broker.authorize({ kind: 'NAVIGATE', url: 'https://jobs.example.com/opening/1' }), 'ALLOW');
    assert.equal(await broker.authorize({ kind: 'NAVIGATE', url: 'https://jobs.example.com/opening/2' }), 'DENY');
  });
});
