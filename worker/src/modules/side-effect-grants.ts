import type { QueueItem } from './types.js';
import { api } from './api-client.js';
import { logger } from './logger.js';
const log = logger('side-effect-grants');
import {
  BrowserActionBroker,
  type LocalSideEffectGrant,
  type SideEffectKind,
} from './browser-action-broker.js';

type GenericKind = Exclude<SideEffectKind, 'FINAL_SUBMIT'>;

const grantLabel = (kind: GenericKind) => kind.toLowerCase();

type Target =
  | { kind: 'CV_UPLOAD' }
  | { kind: 'PORTAL_ACCOUNT_CREATE' }
  | { kind: 'TERMS_ACCEPT'; termsUrl: string; termsDocumentHash: string }
  | { kind: 'EMAIL_SEND'; recipient: string };

type GrantResponse = {
  success: boolean;
  ok: boolean;
  reason?: string;
  grant?: Omit<LocalSideEffectGrant, 'issuedAt' | 'expiresAt'> & {
    issuedAt: string;
    expiresAt: string;
  };
};

function requestBody(item: QueueItem, target: Target, currentUrl: string): Record<string, unknown> | null {
  let origin: string;
  try {
    origin = new URL(currentUrl).origin;
  } catch {
    return null;
  }
  if (!item.applyTaskId
    || !Number.isSafeInteger(item.attemptCount)
    || !item.browserFenceToken
    || !item.browserLeaseId
    || !Number.isSafeInteger(item.browserLeaseGeneration)) {
    return null;
  }
  return {
    jobKey: item.jobKey,
    kind: target.kind,
    taskId: item.applyTaskId,
    attempt: item.attemptCount,
    workerId: item.workerId,
    leaseToken: item.browserFenceToken,
    browserFence: item.browserLeaseId,
    browserLeaseGeneration: item.browserLeaseGeneration,
    cancelEpoch: item.cancelEpoch,
    origin,
    ...(target.kind === 'TERMS_ACCEPT'
      ? { termsUrl: target.termsUrl, termsDocumentHash: target.termsDocumentHash }
      : {}),
    ...(target.kind === 'EMAIL_SEND' ? { recipient: target.recipient } : {}),
  };
}

function parseGrant(response: GrantResponse): LocalSideEffectGrant | null {
  const raw = response.grant;
  if (!response.ok || !raw) return null;
  const issuedAt = Date.parse(raw.issuedAt);
  const expiresAt = Date.parse(raw.expiresAt);
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt)) return null;
  return { ...raw, issuedAt, expiresAt };
}

/**
 * Obtain a server-issued capability, revalidate/consume it immediately before
 * the effect, then let the local BrowserActionBroker authorize one host action.
 */
export async function acquireHostSideEffectGrant(args: {
  item: QueueItem;
  broker: BrowserActionBroker;
  currentUrl: string;
  target: Target;
}): Promise<LocalSideEffectGrant | null> {
  const label = grantLabel(args.target.kind);
  const base = requestBody(args.item, args.target, args.currentUrl);
  if (!base || !args.item.workerId) return null;

  const issued = await api<GrantResponse>('/api/worker/side-effect-grants', {
    method: 'POST',
    body: JSON.stringify({ ...base, action: 'issue' }),
    timeoutMs: 15_000,
  }).catch((error) => {
    log.info(`[job ${args.item.jobKey}] ${label} grant issue failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  if (!issued?.ok || !issued.grant) {
    log.info(`[job ${args.item.jobKey}] ${label} grant issue not ok: ok=${issued?.ok} grant=${Boolean(issued?.grant)} reason=${issued?.reason ?? 'none'}`);
    return null;
  }

  const consumed = await api<GrantResponse>('/api/worker/side-effect-grants', {
    method: 'POST',
    body: JSON.stringify({
      ...base,
      action: 'consume',
      grantId: issued.grant.grantId,
      token: issued.grant.token,
    }),
    timeoutMs: 15_000,
  }).catch((error) => {
    log.info(`[job ${args.item.jobKey}] ${label} grant consume failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  if (!consumed?.ok || !consumed.grant) {
    log.info(`[job ${args.item.jobKey}] ${label} grant consume not ok: ok=${consumed?.ok} grant=${Boolean(consumed?.grant)} reason=${consumed?.reason ?? 'none'}`);
    return null;
  }
  const grant = parseGrant(consumed);
  if (!grant) {
    log.info(`[job ${args.item.jobKey}] ${label} grant parse failed`);
    return null;
  }

  try {
    args.broker.registerGrant(grant);
    log.info(`[job ${args.item.jobKey}] ${label} grant registered: kind=${grant.kind} origin=${grant.origin}`);
  } catch (error) {
    log.info(`[job ${args.item.jobKey}] ${label} grant register failed: ${error instanceof Error ? error.message : String(error)}`);
    await completeHostSideEffectGrant({ item: args.item, grant, succeeded: false });
    return null;
  }
  const decision = await args.broker.authorize({
    kind: args.target.kind,
    currentUrl: args.currentUrl,
    grantToken: grant.token,
  });
  if (decision !== 'HOST_HANDLED') {
    log.info(`[job ${args.item.jobKey}] ${label} grant authorize denied: decision=${decision} currentUrl=${args.currentUrl}`);
    await completeHostSideEffectGrant({ item: args.item, grant, succeeded: false });
    return null;
  }
  log.info(`[job ${args.item.jobKey}] ${label} grant acquired`);
  return grant;
}

/**
 * Issue and locally authorize a capability while leaving its durable row in
 * ISSUED. The host effect endpoint must consume it transactionally immediately
 * before the external call (used by EMAIL_SEND).
 */
export async function issueHostSideEffectGrant(args: {
  item: QueueItem;
  broker: BrowserActionBroker;
  currentUrl: string;
  target: Target;
}): Promise<LocalSideEffectGrant | null> {
  const base = requestBody(args.item, args.target, args.currentUrl);
  if (!base || !args.item.workerId) return null;
  const response = await api<GrantResponse>('/api/worker/side-effect-grants', {
    method: 'POST',
    body: JSON.stringify({ ...base, action: 'issue' }),
    timeoutMs: 15_000,
  }).catch(() => null);
  const grant = response ? parseGrant(response) : null;
  if (!grant) return null;
  try {
    args.broker.registerGrant(grant);
  } catch {
    return null;
  }
  const decision = await args.broker.authorize({
    kind: args.target.kind,
    currentUrl: args.currentUrl,
    grantToken: grant.token,
  });
  return decision === 'HOST_HANDLED' ? grant : null;
}

export async function completeHostSideEffectGrant(args: {
  item: QueueItem;
  grant: LocalSideEffectGrant;
  succeeded: boolean;
}): Promise<void> {
  await api('/api/worker/side-effect-grants', {
    method: 'POST',
    body: JSON.stringify({
      action: 'complete',
      jobKey: args.item.jobKey,
      grantId: args.grant.grantId,
      token: args.grant.token,
      succeeded: args.succeeded,
    }),
    timeoutMs: 10_000,
  }).catch(() => null);
}

export type { GenericKind, Target as SideEffectGrantTarget };
