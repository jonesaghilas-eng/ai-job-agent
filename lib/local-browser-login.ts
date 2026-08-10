import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { chromium, type BrowserContext } from 'playwright';
import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { runWithTenant } from './tenant';

const LEASE_MS = 30 * 60_000;
const RENEW_MS = 45_000;

const PROVIDER_URLS: Record<string, string> = {
  teamtailor: 'https://candidate.teamtailor.com/',
  workday: 'https://www.myworkday.com/',
  linkedin: 'https://www.linkedin.com/jobs/',
  platsbanken: 'https://arbetsformedlingen.se/logga-in',
  arbetsformedlingen: 'https://arbetsformedlingen.se/logga-in',
  greenhouse: 'https://www.greenhouse.com/',
  lever: 'https://www.lever.co/',
  ashby: 'https://www.ashbyhq.com/',
};

type LocalLoginSession = {
  id: string;
  userId: string;
  provider: string;
  profileKey: string;
  ownerTaskId: string;
  leaseId: string;
  fenceToken: string;
  generation: number;
  context: BrowserContext;
  startedAt: Date;
  renewTimer: ReturnType<typeof setInterval>;
  closing: boolean;
};

declare global {
  var __nexusLocalLoginSessions: Map<string, LocalLoginSession> | undefined;
}

const sessions = globalThis.__nexusLocalLoginSessions ?? new Map<string, LocalLoginSession>();
globalThis.__nexusLocalLoginSessions = sessions;

export class BrowserProfileBusyError extends Error {
  constructor(public readonly retryAt: Date) {
    super('BROWSER_PROFILE_BUSY');
  }
}

function safeProfileKey(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]+/g, '_').slice(0, 120) || 'default';
}

function profileRoot(): string {
  return process.env.USER_DATA_DIR
    || path.join(process.env.NEXUS_STATE_DIR || path.join(os.homedir(), '.nexus-data'), 'worker-profile');
}

export function localStagehandProfileDir(userId: string): string {
  return path.join(profileRoot(), `${safeProfileKey(userId)}-stagehand`);
}

function providerUrl(provider: string, requested?: string | null): string {
  if (requested) {
    try {
      const parsed = new URL(requested);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
    } catch {
      // Fall through to the provider's known URL.
    }
  }
  return PROVIDER_URLS[provider.toLowerCase().replace(/[^a-z0-9]+/g, '')] || 'https://www.google.com/';
}

async function reserveLease(userId: string, profileKey: string, ownerTaskId: string) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    const fenceToken = randomBytes(32).toString('base64url');
    let result: { id: string; fence_token: string; generation: number } | null;
    try {
      result = await prisma.$transaction(async (tx) => {
        const where = { user_id_profile_key: { user_id: userId, profile_key: profileKey } };
        const existing = await tx.browserLease.findUnique({ where });
        if (
          existing
          && existing.status === 'ACTIVE'
          && existing.lease_until > now
          && existing.owner_task_id !== ownerTaskId
        ) {
          throw new BrowserProfileBusyError(existing.lease_until);
        }
        if (!existing) {
          const lease = await tx.browserLease.create({
            data: {
              user_id: userId,
              profile_key: profileKey,
              owner_task_id: ownerTaskId,
              fence_token: fenceToken,
              generation: 1,
              engine: 'LOGIN',
              status: 'ACTIVE',
              lease_until: leaseUntil,
            },
          });
          return lease;
        }
        const updated = await tx.browserLease.updateMany({
          where: { id: existing.id, generation: existing.generation },
          data: {
            owner_task_id: ownerTaskId,
            fence_token: fenceToken,
            generation: existing.generation + 1,
            engine: 'LOGIN',
            status: 'ACTIVE',
            cdp_url: null,
            lease_until: leaseUntil,
          },
        });
        if (updated.count !== 1) return null;
        return tx.browserLease.findUniqueOrThrow({ where: { id: existing.id } });
      }, { timeout: 10_000, maxWait: 5_000 });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') continue;
      throw error;
    }
    if (result) {
      return {
        leaseId: result.id,
        fenceToken: result.fence_token,
        generation: result.generation,
      };
    }
  }
  throw new Error('BROWSER_LEASE_ACQUIRE_CONFLICT');
}

type LocalLeaseBinding = Pick<
  LocalLoginSession,
  'userId' | 'profileKey' | 'ownerTaskId' | 'leaseId' | 'fenceToken' | 'generation'
>;

async function releaseLease(session: LocalLeaseBinding) {
  await runWithTenant(session.userId, () =>
    prisma.browserLease.updateMany({
      where: {
        id: session.leaseId,
        user_id: session.userId,
        profile_key: session.profileKey,
        owner_task_id: session.ownerTaskId,
        fence_token: session.fenceToken,
        generation: session.generation,
        status: 'ACTIVE',
      },
      data: { status: 'RELEASED', lease_until: new Date(), cdp_url: null },
    })
  );
}

async function closeSession(session: LocalLoginSession): Promise<void> {
  if (session.closing) return;
  session.closing = true;
  clearInterval(session.renewTimer);
  sessions.delete(session.userId);
  await session.context.close().catch(() => {});
  await releaseLease(session).catch(() => {});
}

export async function startLocalLoginBrowser(args: {
  userId: string;
  provider: string;
  loginUrl?: string | null;
}) {
  const existing = sessions.get(args.userId);
  if (existing && !existing.closing) {
    return {
      sessionId: existing.id,
      provider: existing.provider,
      startedAt: existing.startedAt,
      alreadyOpen: true,
    };
  }

  const profileKey = safeProfileKey(args.userId);
  const sessionId = randomUUID();
  const ownerTaskId = `login:${sessionId}`;
  const lease = await reserveLease(args.userId, profileKey, ownerTaskId);

  const directory = localStagehandProfileDir(args.userId);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let context: BrowserContext | null = null;
  try {
    context = await chromium.launchPersistentContext(directory, {
      headless: false,
      viewport: { width: 1280, height: 900 },
      locale: 'sv-SE',
      timezoneId: 'Europe/Stockholm',
      acceptDownloads: true,
      args: ['--window-position=70,90', '--window-size=1320,1000', '--disable-dev-shm-usage'],
    });
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(providerUrl(args.provider, args.loginUrl), { waitUntil: 'domcontentloaded', timeout: 45_000 });

    const session: LocalLoginSession = {
      id: sessionId,
      userId: args.userId,
      provider: args.provider,
      profileKey,
      ownerTaskId,
      leaseId: lease.leaseId,
      fenceToken: lease.fenceToken,
      generation: lease.generation,
      context,
      startedAt: new Date(),
      renewTimer: setInterval(() => {
        void runWithTenant(args.userId, () =>
          prisma.browserLease.updateMany({
            where: {
              id: lease.leaseId,
              user_id: args.userId,
              profile_key: profileKey,
              owner_task_id: ownerTaskId,
              fence_token: lease.fenceToken,
              generation: lease.generation,
              status: 'ACTIVE',
              lease_until: { gt: new Date() },
            },
            data: { lease_until: new Date(Date.now() + LEASE_MS) },
          })
        ).then((renewed) => {
          if (renewed.count !== 1) void closeSession(session);
        }).catch(() => { void closeSession(session); });
      }, RENEW_MS),
      closing: false,
    };
    session.renewTimer.unref();
    sessions.set(args.userId, session);
    context.on('close', () => { void closeSession(session); });
    return { sessionId, provider: args.provider, startedAt: session.startedAt, alreadyOpen: false };
  } catch (error) {
    await context?.close().catch(() => {});
    await releaseLease({ userId: args.userId, profileKey, ownerTaskId, ...lease }).catch(() => {});
    throw error;
  }
}

export async function finishLocalLoginBrowser(userId: string, sessionId?: string | null): Promise<boolean> {
  const session = sessions.get(userId);
  if (!session || (sessionId && session.id !== sessionId)) return false;
  await closeSession(session);
  return true;
}

export function localLoginBrowserStatus(userId: string) {
  const session = sessions.get(userId);
  if (!session || session.closing) return { active: false as const };
  return {
    active: true as const,
    sessionId: session.id,
    provider: session.provider,
    startedAt: session.startedAt,
  };
}
