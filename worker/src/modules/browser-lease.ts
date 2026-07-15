import type { QueueItem } from './types.js';
import { api } from './api-client.js';
import { localProfileKey, safeProfileKey } from './browser-session.js';

const RENEW_MS = Math.max(Number(process.env.BROWSER_LEASE_RENEW_MS ?? '45000'), 1_000);

type BrowserEngine = 'STAGEHAND' | 'PLAYWRIGHT' | 'SKYVERN';

type LeaseResponse = {
  success: boolean;
  lease?: {
    id?: string;
    fenceToken?: string;
    generation?: number;
    leaseUntil?: string;
  };
};

export class BrowserLeaseLostError extends Error {
  constructor(message = 'BROWSER_LEASE_LOST') {
    super(message);
    this.name = 'BrowserLeaseLostError';
  }
}

export type BrowserLeaseHandle = {
  profileKey: string;
  ownerTaskId: string;
  leaseId: string;
  fenceToken: string;
  generation: number;
  signal: AbortSignal;
  assertActive: () => void;
  isLost: () => boolean;
  renewNow: () => Promise<void>;
  setEngine: (engine: BrowserEngine, cdpUrl?: string | null) => Promise<void>;
  release: () => Promise<void>;
};

function parseLease(response: LeaseResponse): {
  id: string;
  fenceToken: string;
  generation: number;
  leaseUntil: string;
} {
  const lease = response.lease;
  const expires = Date.parse(String(lease?.leaseUntil ?? ''));
  if (
    !lease?.id
    || !lease.fenceToken
    || !Number.isSafeInteger(lease.generation)
    || Number(lease.generation) < 1
    || !Number.isFinite(expires)
    || expires <= Date.now()
  ) {
    throw new Error('INVALID_BROWSER_LEASE_RESPONSE');
  }
  return {
    id: lease.id,
    fenceToken: lease.fenceToken,
    generation: Number(lease.generation),
    leaseUntil: new Date(expires).toISOString(),
  };
}

export async function acquireBrowserLease(item: QueueItem): Promise<BrowserLeaseHandle> {
  if (!item.userId) throw new Error('browser lease requires a tenant userId');
  const profileKey = safeProfileKey(localProfileKey(item));
  const ownerTaskId = item.applyTaskId ?? `legacy:${item.jobKey}`;
  let engine: BrowserEngine = 'STAGEHAND';
  let cdpUrl: string | null = null;
  let released = false;
  let renewing = false;
  let lostReason: BrowserLeaseLostError | null = null;
  let expiresAt = 0;
  const lostController = new AbortController();

  const acquired = parseLease(await api<LeaseResponse>('/api/worker/browser-lease', {
    method: 'POST',
    body: JSON.stringify({
      action: 'ACQUIRE',
      userId: item.userId,
      profileKey,
      ownerTaskId,
      engine,
      cdpUrl,
    }),
  }));
  expiresAt = Date.parse(acquired.leaseUntil);

  // The queue item is the context passed through every engine and into the
  // deterministic submit executor. Binding the live fence here prevents a
  // caller from accidentally using stale data returned by the queue endpoint.
  item.browserLeaseId = acquired.id;
  item.browserFenceToken = acquired.fenceToken;
  item.browserLeaseGeneration = acquired.generation;
  item.browserLeaseUntil = acquired.leaseUntil;

  const markLost = (cause: unknown) => {
    if (lostReason || released) return;
    const detail = cause instanceof Error && cause.message
      ? cause.message.replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]')
      : 'renewal failed';
    lostReason = new BrowserLeaseLostError(`BROWSER_LEASE_LOST: ${detail}`);
    lostController.abort(lostReason);
  };

  const assertActive = () => {
    if (lostReason) throw lostReason;
    if (released) throw new BrowserLeaseLostError('BROWSER_LEASE_RELEASED');
    if (Date.now() >= expiresAt) {
      markLost(new Error('lease expired before a confirmed renewal'));
      throw lostReason ?? new BrowserLeaseLostError();
    }
  };

  const writeBound = async (action: 'RENEW' | 'SET_ENGINE' | 'RELEASE'): Promise<LeaseResponse> => {
    const response = await api<LeaseResponse>('/api/worker/browser-lease', {
      method: 'POST',
      body: JSON.stringify({
        action,
        userId: item.userId,
        profileKey,
        ownerTaskId,
        leaseId: acquired.id,
        fenceToken: acquired.fenceToken,
        generation: acquired.generation,
        engine,
        cdpUrl,
      }),
    });
    return response;
  };

  const renew = async () => {
    if (released || lostReason || renewing) return;
    renewing = true;
    try {
      const response = parseLease(await writeBound('RENEW'));
      if (
        response.id !== acquired.id
        || response.fenceToken !== acquired.fenceToken
        || response.generation !== acquired.generation
      ) {
        throw new Error('renewal returned a different browser fence');
      }
      expiresAt = Date.parse(response.leaseUntil);
      item.browserLeaseUntil = response.leaseUntil;
    } catch (error) {
      markLost(error);
    } finally {
      renewing = false;
    }
  };

  const timer = setInterval(() => {
    void renew();
  }, RENEW_MS);
  timer.unref();

  return {
    profileKey,
    ownerTaskId,
    leaseId: acquired.id,
    fenceToken: acquired.fenceToken,
    generation: acquired.generation,
    signal: lostController.signal,
    assertActive,
    isLost: () => Boolean(lostReason),
    renewNow: async () => {
      assertActive();
      await renew();
      assertActive();
    },
    setEngine: async (nextEngine, nextCdpUrl) => {
      assertActive();
      engine = nextEngine;
      cdpUrl = nextCdpUrl ?? cdpUrl;
      try {
        const response = parseLease(await writeBound('SET_ENGINE'));
        if (
          response.id !== acquired.id
          || response.fenceToken !== acquired.fenceToken
          || response.generation !== acquired.generation
        ) {
          throw new Error('engine handoff returned a different browser fence');
        }
        expiresAt = Date.parse(response.leaseUntil);
        item.browserLeaseUntil = response.leaseUntil;
      } catch (error) {
        markLost(error);
        throw lostReason ?? error;
      }
    },
    release: async () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      await writeBound('RELEASE').catch(() => {});
    },
  };
}
