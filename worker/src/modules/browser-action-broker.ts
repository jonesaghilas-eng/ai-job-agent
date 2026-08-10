import { lookup as dnsLookup } from 'node:dns/promises';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { getDomain } from 'tldts';
import type { BrowserContext, Route, WebSocketRoute } from 'playwright';
import { providerAssetOrigins, providerAssetHostPatterns } from './url-utils.js';

// Local validation runs on the user's own Mac. In that mode the test-portal
// and other loopback services are legitimate apply targets; the production
// HTTPS+public-origin gate is relaxed but scheme hygiene is still enforced.
const LOCAL_BROKER = process.env.NEXUS_LOCAL_MODE === 'true';

export type BrowserActionKind =
  | 'NAVIGATE'
  | 'SCROLL'
  | 'FILL'
  | 'CLICK'
  | 'CV_UPLOAD'
  | 'PORTAL_ACCOUNT_CREATE'
  | 'TERMS_ACCEPT'
  | 'FINAL_SUBMIT'
  | 'EMAIL_SEND';

export type SideEffectKind =
  | 'CV_UPLOAD'
  | 'PORTAL_ACCOUNT_CREATE'
  | 'TERMS_ACCEPT'
  | 'FINAL_SUBMIT'
  | 'EMAIL_SEND';

export type BrowserActionDecision = 'ALLOW' | 'DENY' | 'HOST_HANDLED';

export interface ProposedBrowserAction {
  kind: BrowserActionKind;
  url?: string;
  currentUrl?: string;
  fieldType?: string;
  valueRef?: string;
  grantToken?: string;
  description?: string;
  isFormSubmit?: boolean;
  insideForm?: boolean;
  hasPassword?: boolean;
  hasEmail?: boolean;
  hasApplicationControl?: boolean;
  hasVerificationControl?: boolean;
  hasStepIndicator?: boolean;
  purpose?:
    | 'OPEN_APPLICATION'
    | 'NEXT_STEP'
    | 'COOKIE_PREFERENCE'
    | 'PORTAL_LOGIN'
    | 'OPEN_PORTAL_ACCOUNT'
    | 'VERIFICATION';
}

export interface LocalSideEffectGrant {
  token: string;
  kind: SideEffectKind;
  grantId: string;
  intentId?: string;
  userId: string;
  jobKey: string;
  taskId?: string;
  attempt?: number;
  workerId: string | null;
  leaseSnapshot: string | null;
  fenceSnapshot: string | null;
  fenceGeneration: number | null;
  cancelEpoch: number | null;
  policyHash: string;
  factHash: string | null;
  /** Immutable hash of the job content the capability was issued for. */
  jobHash: string;
  documentHash: string | null;
  snapshotHash: string;
  effectKey?: string;
  targetHash?: string;
  consentVersion?: string;
  quotaReservationId?: string;
  dayKey?: string;
  slot?: number;
  cap?: number;
  origin: string;
  ttlMs: number;
  issuedAt: number;
  expiresAt: number;
}

type Resolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const BLOCKED_PORTS = new Set(['3210', '3000', '5000', '8000', '8080', '8443', '9000', '9222', '9223', '9515']);
const DNS_PIN_TTL_MS = 5 * 60 * 1000;

// Local test HTTP is only allowed on the known test-portal port. A port
// override lets isolated runs (e.g. test-portal e2e on a random port) work
// without weakening the loopback gate for arbitrary local services.
function allowedLocalHttpPort(port: string): boolean {
  const envPort = process.env.NEXUS_TEST_PORTAL_PORT;
  if (port === '') return false; // default http port 80 is not a test portal
  if (port === '3999') return true;
  if (envPort) {
    for (const p of envPort.split(',')) {
      if (p.trim() === port) return true;
    }
  }
  return false;
}

function isAllowedLocalHttpOrigin(url: URL): boolean {
  const host = normalizedHostname(url.hostname);
  if (host !== 'localhost' && host !== '127.0.0.1') return false;
  return allowedLocalHttpPort(url.port);
}

function normalizedHostname(value: string): string {
  return value.toLowerCase().replace(/\.$/, '');
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, nested]) => [key, canonical(nested)]),
    );
  }
  return value;
}

function hashSnapshot(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function stockholmDayKey(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Stockholm',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function isBlockedIpv4(address: string): boolean {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = octets;
  return a === 0
    || a === 10
    || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 168)
    || (a === 192 && b === 88 && c === 99)
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224;
}

function hextetPairToIpv4(a: string, b: string): string {
  const x = parseInt(a, 16);
  const y = parseInt(b, 16);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return '';
  return `${(x >> 8) & 0xff}.${x & 0xff}.${(y >> 8) & 0xff}.${y & 0xff}`;
}

function isBlockedIp(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return isBlockedIpv4(address);
  if (family !== 6) return true;
  const lower = address.toLowerCase().split('%')[0];
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('ff')) return true;
  // Well-known IPv4/IPv6 translation prefix 64:ff9b::/96 (RFC 6052).
  // The lower 32 bits are an IPv4 address; allow it only if that IPv4 is public.
  // Network-Specific Prefix 64:ff9b:1::/48 (RFC 8215) may map private networks.
  if (lower.startsWith('64:ff9b:')) {
    if (lower.startsWith('64:ff9b:1:')) return true;
    const parts = lower.split(':').filter(Boolean);
    const last = parts[parts.length - 1] ?? '';
    if (last.includes('.')) return isBlockedIpv4(last);
    const secondLast = parts[parts.length - 2] ?? '';
    if (last && secondLast) return isBlockedIpv4(hextetPairToIpv4(secondLast, last));
    return true;
  }
  if (lower.startsWith('100:')) return true;
  if (lower.startsWith('2001:0000:') || lower.startsWith('2001:0:')) return true;
  if (lower.startsWith('2001:db8:') || lower.startsWith('2002:')) return true;
  if (lower.startsWith('::ffff:')) return isBlockedIpv4(lower.slice('::ffff:'.length));
  return false;
}

function parsePublicHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    // Production application traffic is HTTPS-only. In local validation mode
    // only the test-portal (or an explicit port override) may be an http target.
    if (!LOCAL_BROKER && url.protocol !== 'https:') return null;
    if (LOCAL_BROKER && url.protocol === 'http:' && !isAllowedLocalHttpOrigin(url)) return null;
    if (url.username || url.password) return null;
    if (BLOCKED_PORTS.has(url.port)) return null;
    const hostname = normalizedHostname(url.hostname);
    const ipHostname = hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
    if (!hostname) return null;
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
      // In local test mode only the bare `localhost` name is acceptable; all
      // other `.local`/`.localhost` labels are treated as private scope.
      if (!LOCAL_BROKER || hostname !== 'localhost') return null;
    }
    if (net.isIP(ipHostname)) {
      if (ipHostname === '0.0.0.0') return null;
      // Local validation may use 127.0.0.1 as the loopback apply target, but
      // no other private/link-local/multicast address is acceptable.
      const isLocalLoopback = LOCAL_BROKER && ipHostname === '127.0.0.1';
      if (!isLocalLoopback && isBlockedIp(ipHostname)) return null;
    }
    return url;
  } catch {
    return null;
  }
}

async function defaultResolver(hostname: string): Promise<Array<{ address: string; family: number }>> {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

/**
 * Host-owned policy boundary for browser actions. Model/page proposals are data;
 * this broker alone decides whether the host may execute them.
 */
export class BrowserActionBroker {
  private readonly userId?: string;
  private readonly jobKey: string;
  private readonly taskId?: string;
  private readonly attempt?: number;
  private readonly workerId?: string;
  private readonly cancelEpoch?: number;
  private readonly allowedOrigins = new Set<string>();
  private readonly allowedBaseDomains = new Set<string>();
  private readonly allowedHostPatterns: RegExp[] = [];
  private readonly resolver: Resolver;
  private readonly resolvedAddresses = new Map<string, { addresses: string[]; checkedAt: number }>();
  private readonly grants = new Map<SideEffectKind, LocalSideEffectGrant>();

  private registerAllowedOrigin(origin: string): void {
    this.allowedOrigins.add(origin);
    try {
      const url = new URL(origin);
      const host = url.hostname.toLowerCase();
      // Loopback, bare hostnames and IP literals are not suitable base domains;
      // origin gating for them is exact-origin only to prevent port-hopping.
      if (net.isIP(host) || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return;
      const base = getDomain(host);
      if (base) this.allowedBaseDomains.add(base);
    } catch { /* ignore malformed origins */ }
  }

  constructor(args: {
    applyUrl: string;
    userId?: string;
    jobKey: string;
    taskId?: string;
    attempt?: number;
    workerId?: string;
    cancelEpoch?: number;
    allowedOrigins?: string[];
    resolver?: Resolver;
  }) {
    const initial = parsePublicHttpUrl(args.applyUrl);
    if (!initial) throw new Error('UNSAFE_APPLY_ORIGIN');
    this.registerAllowedOrigin(initial.origin);
    for (const raw of args.allowedOrigins ?? []) {
      const parsed = parsePublicHttpUrl(raw);
      if (parsed) this.registerAllowedOrigin(parsed.origin);
    }
    for (const origin of providerAssetOrigins(args.applyUrl)) {
      this.registerAllowedOrigin(origin);
    }
    this.allowedHostPatterns.push(...providerAssetHostPatterns(args.applyUrl));
    this.userId = args.userId;
    this.jobKey = args.jobKey;
    this.taskId = args.taskId;
    this.attempt = args.attempt;
    this.workerId = args.workerId;
    this.cancelEpoch = args.cancelEpoch;
    this.resolver = args.resolver ?? defaultResolver;
  }

  registerGrant(grant: LocalSideEffectGrant): void {
    const now = Date.now();
    const hash = /^[a-f0-9]{64}$/;
    if (!grant.grantId) throw new Error('GRANT_IDENTITY_MISSING');
    if (grant.kind === 'FINAL_SUBMIT' && (!grant.intentId || !grant.quotaReservationId)) {
      throw new Error('GRANT_IDENTITY_MISSING');
    }
    if (this.userId && grant.userId !== this.userId) throw new Error('GRANT_USER_MISMATCH');
    if (grant.jobKey !== this.jobKey) throw new Error('GRANT_JOB_MISMATCH');
    if (this.taskId && grant.taskId !== this.taskId) throw new Error('GRANT_TASK_MISMATCH');
    if (this.attempt !== undefined && grant.attempt !== this.attempt) throw new Error('GRANT_ATTEMPT_MISMATCH');
    if (this.workerId && grant.workerId !== this.workerId) throw new Error('GRANT_WORKER_MISMATCH');
    if (this.cancelEpoch !== undefined && grant.cancelEpoch !== this.cancelEpoch) throw new Error('GRANT_CANCEL_EPOCH_MISMATCH');
    if (grant.ttlMs !== 45_000 || grant.expiresAt - grant.issuedAt !== grant.ttlMs) throw new Error('GRANT_TTL_INVALID');
    if (grant.issuedAt > now + 5_000 || grant.issuedAt < now - grant.ttlMs || grant.expiresAt <= now) throw new Error('GRANT_EXPIRY_INVALID');
    if (grant.kind === 'FINAL_SUBMIT') {
      if (!Number.isSafeInteger(grant.cap) || Number(grant.cap) < 1 || Number(grant.cap) > 3) throw new Error('GRANT_QUOTA_CAP_INVALID');
      if (!Number.isSafeInteger(grant.slot) || Number(grant.slot) < 1 || Number(grant.slot) > Number(grant.cap)) throw new Error('GRANT_QUOTA_SLOT_INVALID');
      if (grant.dayKey !== stockholmDayKey(new Date(grant.issuedAt))) throw new Error('GRANT_QUOTA_DAY_INVALID');
    } else if (!grant.effectKey
      || !grant.targetHash
      || !grant.consentVersion
      || !hash.test(grant.effectKey)
      || !hash.test(grant.targetHash)) {
      throw new Error('GRANT_EFFECT_BINDING_INVALID');
    }
    if (!hash.test(grant.policyHash)
      || (grant.factHash !== null && !hash.test(grant.factHash))
      || !hash.test(grant.jobHash)
      || (grant.documentHash !== null && !hash.test(grant.documentHash))
      || !hash.test(grant.snapshotHash)) throw new Error('GRANT_HASH_INVALID');
    if (!Number.isSafeInteger(grant.fenceGeneration)
      || Number(grant.fenceGeneration) < 1
      || !grant.fenceSnapshot
      || !grant.leaseSnapshot?.startsWith(`v1:${grant.fenceGeneration}:`)
      || !hash.test(grant.leaseSnapshot.slice(grant.leaseSnapshot.lastIndexOf(':') + 1))) {
      throw new Error('GRANT_FENCE_INVALID');
    }
    const origin = parsePublicHttpUrl(grant.origin);
    if (!origin || origin.origin !== grant.origin) throw new Error('GRANT_ORIGIN_INVALID');
    if (!this.allowedOrigins.has(grant.origin)) throw new Error('GRANT_ORIGIN_OUTSIDE_GRAPH');
    const baseSnapshot = {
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
    };
    const expectedSnapshotHash = grant.kind === 'FINAL_SUBMIT'
      ? hashSnapshot({
          ...baseSnapshot,
          quota: {
            reservationId: grant.quotaReservationId,
            dayKey: grant.dayKey,
            slot: grant.slot,
            cap: grant.cap,
          },
        })
      : hashSnapshot({
          ...baseSnapshot,
          effect: {
            kind: grant.kind,
            effectKey: grant.effectKey,
            targetHash: grant.targetHash,
            consentVersion: grant.consentVersion,
          },
        });
    if (expectedSnapshotHash !== grant.snapshotHash) throw new Error('GRANT_SNAPSHOT_HASH_MISMATCH');
    this.grants.set(grant.kind, grant);
  }

  private originAllowed(url: URL): boolean {
    if (this.allowedOrigins.has(url.origin)) return true;
    const host = url.hostname.toLowerCase();
    // Use an effective-TLD+1 aware base domain. This prevents public-suffix
    // pivoting, e.g. an allowed job on jobs.company.co.uk from also granting
    // every other .co.uk domain.
    const hostBase = net.isIP(host) || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
      ? ''
      : (getDomain(host) ?? '');
    if (hostBase && url.protocol === 'https:' && this.allowedBaseDomains.has(hostBase)) return true;
    // Also allow any direct subdomain of an explicitly allowed host, but only
    // when the scheme and port match to prevent origin pivoting.
    for (const allowed of this.allowedOrigins) {
      try {
        const allowedUrl = new URL(allowed);
        const allowedHost = allowedUrl.hostname.toLowerCase();
        if (allowedUrl.protocol !== url.protocol || allowedUrl.port !== url.port) continue;
        // Loopback and IP literals must be exact-origin only (no port/protocol
        // pivoting via subdomain match).
        if (net.isIP(allowedHost) || allowedHost === 'localhost' || allowedHost.endsWith('.localhost') || allowedHost.endsWith('.local')) {
          if (host === allowedHost) return true;
          continue;
        }
        if (allowedHost && (host === allowedHost || host.endsWith(`.${allowedHost}`))) return true;
      } catch { /* ignore */ }
    }
    // Provider-specific wildcard patterns (e.g. S3-backed file uploads).
    if (this.allowedHostPatterns.some((pattern) => pattern.test(host))) return true;
    return false;
  }

  private async validatePublicResolution(hostname: string): Promise<boolean> {
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return true;
    if (hostname.endsWith('.localhost') || hostname.endsWith('.local')) return false;
    try {
      const addresses = (await this.resolver(hostname)).map(({ address }) => address.toLowerCase()).sort();
      if (addresses.length === 0) return false;
      if (addresses.some((address) => isBlockedIp(address))) return false;
      // DNS pinning / rebinding guard: public hostnames must have at least one
      // address in common with a recent resolution. CDN round-robins usually
      // overlap across the pin window; a complete swap is treated as rebinding.
      const now = Date.now();
      const prior = this.resolvedAddresses.get(hostname);
      if (prior && now - prior.checkedAt < DNS_PIN_TTL_MS) {
        const overlap = addresses.some((address) => prior.addresses.includes(address));
        if (!overlap) return false;
      }
      this.resolvedAddresses.set(hostname, { addresses, checkedAt: now });
      return true;
    } catch {
      return false;
    }
  }

  async authorizeNavigation(rawUrl: string): Promise<BrowserActionDecision> {
    const url = parsePublicHttpUrl(rawUrl);
    if (!url) return 'DENY';
    const hostname = normalizedHostname(url.hostname);
    if (!this.originAllowed(url)) return 'DENY';
    if (!(await this.validatePublicResolution(hostname))) return 'DENY';
    return 'ALLOW';
  }

  async authorizeNetworkRequest(rawUrl: string): Promise<BrowserActionDecision> {
    const url = parsePublicHttpUrl(rawUrl);
    if (!url) return 'DENY';
    const hostname = normalizedHostname(url.hostname);
    if (!this.originAllowed(url)) return 'DENY';
    return (await this.validatePublicResolution(hostname)) ? 'ALLOW' : 'DENY';
  }

  async authorize(action: ProposedBrowserAction): Promise<BrowserActionDecision> {
    if (action.kind === 'NAVIGATE') return action.url ? this.authorizeNavigation(action.url) : 'DENY';
    const current = parsePublicHttpUrl(action.currentUrl ?? '');
    if ((action.kind === 'SCROLL' || action.kind === 'CLICK' || action.kind === 'FILL')
      && (!current || !this.originAllowed(current))) return 'DENY';
    if (action.kind === 'SCROLL') return 'ALLOW';
    if (action.kind === 'CLICK') {
      const description = (action.description ?? '').toLowerCase();
      if (!description) return 'DENY';
      if (action.purpose === 'PORTAL_LOGIN') {
        if (action.hasApplicationControl
          || !action.hasPassword
          || !/(log in|login|sign in|logga in|fortsätt|continue)/i.test(description)) return 'DENY';
        return 'HOST_HANDLED';
      }
      if (action.purpose === 'VERIFICATION') {
        if (!action.hasVerificationControl
          || !/(verify|confirm|continue|submit|verifiera|bekräfta|fortsätt|skicka|logga in)/i.test(description)) return 'DENY';
        return 'HOST_HANDLED';
      }
      if (action.purpose === 'NEXT_STEP') {
        if (!/(next|continue|fortsätt|nästa|proceed|save and continue|spara och fortsätt|vidare)/i.test(description)) return 'DENY';
        if (action.isFormSubmit && !action.hasStepIndicator) return 'DENY';
      } else if (action.isFormSubmit) {
        return 'DENY';
      }
      if (action.purpose === 'OPEN_APPLICATION') {
        if (action.insideForm || !/(apply|application|ansök|sök tjänsten|start application|ladda upp cv|submit cv|send cv)/i.test(description)) return 'DENY';
      }
      if (action.purpose === 'COOKIE_PREFERENCE'
        && !/(necessary|nödvändig|nödvändiga|avvisa|neka|reject|decline)/i.test(description)) return 'DENY';
      if (action.purpose === 'OPEN_PORTAL_ACCOUNT') {
        if (action.insideForm || !/(create account|sign up|register|registrera|skapa konto|skapa profil|new account|nytt konto)/i.test(description)) return 'DENY';
      }
      if (/(submit|send application|skicka (in )?ansökan|slutför ansökan|complete application|final|confirm application)/i.test(description)) return 'DENY';
      if (/(captcha|robot|bankid|two.?factor|2fa|mfa|verification code|verifieringskod)/i.test(description)) return 'DENY';
      if (/(newsletter|marketing|nyhetsbrev|erbjudanden|kampanj)/i.test(description)) return 'DENY';
      if (/(terms|privacy|gdpr|consent|villkor|integritet|samtycke|create account|skapa konto|register)/i.test(description)) return 'HOST_HANDLED';
      return 'ALLOW';
    }
    if (action.kind === 'FILL') {
      const type = (action.fieldType ?? '').toLowerCase();
      const valueRef = action.valueRef ?? '';
      const factRef = /^FactRef(?::[A-Za-z0-9_.:-]{1,240}|\([A-Za-z0-9_.:-]{1,240}\))$/.test(valueRef);
      const credentialRef = /^CredentialRef(?::[A-Za-z0-9_.:-]{1,240}|\([A-Za-z0-9_.:-]{1,240}\))$/.test(valueRef);
      if (/password|otp|one.?time|personnummer|national.?id|bankid|secret|credential|verification|verifieringskod/.test(type)) {
        return factRef || credentialRef ? 'HOST_HANDLED' : 'DENY';
      }
      return factRef ? 'ALLOW' : 'DENY';
    }
    const grantKind = action.kind as SideEffectKind;
    const grant = this.grants.get(grantKind);
    if (!grant || !action.grantToken || grant.token !== action.grantToken) return 'DENY';
    if (grant.expiresAt <= Date.now()) {
      this.grants.delete(grantKind);
      return 'DENY';
    }
    const target = parsePublicHttpUrl(action.currentUrl ?? action.url ?? '');
    if (!target || target.origin !== grant.origin) return 'DENY';
    // Every irreversible capability is single-use locally as well as server-side.
    this.grants.delete(grantKind);
    return grantKind === 'FINAL_SUBMIT' ? 'ALLOW' : 'HOST_HANDLED';
  }
}

const guardedContexts = new WeakSet<BrowserContext>();

/** Enforce origin/DNS policy on every request, redirect and WebSocket. */
export async function installNavigationGuard(context: BrowserContext, broker: BrowserActionBroker): Promise<void> {
  if (guardedContexts.has(context)) return;
  guardedContexts.add(context);
  await context.route('**/*', async (route: Route) => {
    const request = route.request();
    const decision = request.isNavigationRequest()
      ? await broker.authorize({ kind: 'NAVIGATE', url: request.url() })
      : await broker.authorizeNetworkRequest(request.url());
    if (decision === 'ALLOW') await route.continue();
    else await route.abort('blockedbyclient');
  });
  await context.routeWebSocket('**/*', async (webSocket: WebSocketRoute) => {
    let mapped: string;
    try {
      const url = new URL(webSocket.url());
      if (url.protocol !== 'wss:') throw new Error('insecure websocket');
      url.protocol = 'https:';
      mapped = url.toString();
    } catch {
      await webSocket.close({ code: 1008, reason: 'Nexus network policy' });
      return;
    }
    const decision = await broker.authorize({ kind: 'NAVIGATE', url: mapped });
    if (decision === 'ALLOW') webSocket.connectToServer();
    else await webSocket.close({ code: 1008, reason: 'Nexus network policy' });
  });
}

export const browserActionPolicyInternals = {
  isBlockedIp,
  parsePublicHttpUrl,
};
