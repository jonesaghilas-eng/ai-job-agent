import type { User } from '@prisma/client';
import { prisma } from '@/lib/db';
import { recordEvent, JobEventType } from '@/lib/events';
import { runAsOperator, setTenant } from '@/lib/tenant';

import { GmailSendError, getGmailMessageSummary, getGmailMessageText, searchGmailMessages } from './gmail';
import { confirmSubmittedFromExternal } from './submission';
import { ApplyTaskStatus, refreshApplyRunCounts } from './run';
import { upsertHeartbeat } from '@/lib/ops/heartbeats';
import { runtimeConfig } from '@/lib/runtime-config';
import { gmailCredentialFor } from '@/lib/gmail-credentials';

type CandidateJob = {
  id: string;
  user_id: string;
  title: string;
  company: string;
  apply_target: string | null;
  url: string;
  updated_at: Date;
};

export type GmailConfirmationMatch = {
  messageId: string;
  threadId?: string;
  subject: string;
  from: string;
  snippet: string;
  confidence: number;
  signals: string[];
};

export type GmailConfirmationSweepResult = {
  checked: number;
  matched: number;
  verified: number;
  skippedNoGmail: number;
  needsReconnect: { userId: string; email: string | null; reason: string }[];
  errors: { jobKey?: string; message: string }[];
  matches: { jobKey: string; title: string; company: string; match: GmailConfirmationMatch; dryRun: boolean }[];
};

async function reportSweepHeartbeat(
  userId: string,
  status: 'HEALTHY' | 'DEGRADED',
  success: boolean,
  error: string | null,
  details: Record<string, unknown>,
) {
  setTenant(userId);
  const config = runtimeConfig();
  await upsertHeartbeat(userId, {
    service: 'gmail',
    instanceId: `gmail:${userId}`,
    status,
    success,
    error,
    buildSha: config.buildSha,
    configHash: config.configHash,
    details,
  }).catch(() => {});
}

const CONFIRMATION_RE =
  /(tack för din ansökan|tack för att du ansökte|vi har (tagit emot|mottagit) din ansökan|din ansökan (är|har blivit) (mottagen|registrerad|skickad)|ansökan (har )?(mottagits|registrerats|skickats|tagits emot)|thank you for (your )?(application|applying)|thanks for applying|we (have |'ve |’ve )received your application|application (received|submitted|sent|complete))/i;

const LEGAL_SUFFIX_RE =
  /\b(ab|aktiebolag|sverige|sweden|as|asa|oy|gmbh|ltd|limited|inc|llc|group|stores|store)\b/gi;

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/&amp;/g, '&')
    .replace(/[^a-zåäö0-9]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokens(value: string, min = 4): string[] {
  return [...new Set(normalize(value).replace(LEGAL_SUFFIX_RE, ' ').split(' ').filter((t) => t.length >= min))];
}

function companyStem(company: string): string {
  const t = tokens(company, 3);
  return t.slice(0, 3).join(' ') || normalize(company);
}

function providerTokens(job: CandidateJob): string[] {
  const url = `${job.apply_target ?? ''} ${job.url}`.toLowerCase();
  const providers: string[] = [];
  if (url.includes('teamtailor')) providers.push('teamtailor');
  if (url.includes('recman')) providers.push('recman');
  if (url.includes('workday')) providers.push('workday');
  if (url.includes('greenhouse')) providers.push('greenhouse');
  if (url.includes('lever.co')) providers.push('lever');
  if (url.includes('smartrecruiters')) providers.push('smartrecruiters');
  if (url.includes('arbetsformedlingen') || url.includes('platsbanken')) providers.push('platsbanken', 'arbetsförmedlingen');
  return providers;
}

function gmailQuote(value: string): string {
  return `"${value.replace(/"/g, ' ').replace(/\s+/g, ' ').trim()}"`;
}

export function queriesFor(job: CandidateJob): string[] {
  const company = companyStem(job.company);
  const titleWords = tokens(job.title, 5).slice(0, 4).join(' ');
  const providers = providerTokens(job);
  const baseAge = 'newer_than:45d';
  // Unquoted multi-token terms: Gmail treats a sequence as an AND query, which
  // is more forgiving than an exact quoted phrase (e.g. "Athletic Work Nordic AB"
  // does not appear literally in every confirmation).
  return [
    `${company} ansökan ${baseAge}`,
    `${company} application ${baseAge}`,
    titleWords ? `${titleWords} ansökan ${baseAge}` : '',
    titleWords ? `${titleWords} application ${baseAge}` : '',
    ...providers.flatMap((p) => [`${p} ${company} ${baseAge}`, `${p} application ${baseAge}`]),
    `tack för din ansökan ${company} ${baseAge}`,
    `thank you for applying ${company} ${baseAge}`,
    `vi har mottagit din ansökan ${company} ${baseAge}`,
  ].filter(Boolean);
}

export function scoreMessage(job: CandidateJob, message: { headers: Record<string, string>; snippet?: string; text?: string }): GmailConfirmationMatch | null {
  const subject = message.headers.subject ?? '';
  const from = message.headers.from ?? '';
  const snippet = message.snippet ?? '';
  const text = message.text ?? '';
  const haystack = normalize(`${subject} ${from} ${snippet} ${text.slice(0, 4000)}`);
  const raw = `${subject} ${from} ${snippet} ${text.slice(0, 4000)}`;
  const signals: string[] = [];
  if (CONFIRMATION_RE.test(raw)) signals.push('confirmation_phrase');

  const companyMatches = tokens(job.company, 4).filter((t) => haystack.includes(t));
  if (companyMatches.length > 0) signals.push(`company:${companyMatches.slice(0, 3).join(',')}`);

  const titleMatches = tokens(job.title, 5).filter((t) => haystack.includes(t));
  if (titleMatches.length >= 1) signals.push(`title:${titleMatches.slice(0, 3).join(',')}`);

  const providerMatches = providerTokens(job).filter((t) => haystack.includes(normalize(t)));
  if (providerMatches.length > 0) signals.push(`provider:${providerMatches.join(',')}`);

  const isLikelyDirectReply = /(re:|sv:|angående|gällande|regarding|ansökan|application)/i.test(subject)
    && /(tack|mottag|återkommer|aterkommer|received|application|ansökan)/i.test(raw);
  if (isLikelyDirectReply) signals.push('direct_reply_like');

  // A generic "thanks for applying" message is not an identity signal. Require
  // company/title evidence, or provider plus a title token, to avoid assigning
  // one receipt to many vaguely similar retail/sales jobs.
  const hasIdentity = companyMatches.length > 0
    || titleMatches.length >= 2
    || (providerMatches.length > 0 && titleMatches.length >= 1);
  if (!signals.includes('confirmation_phrase') || !hasIdentity) return null;

  let confidence = 0.55;
  if (companyMatches.length > 0) confidence += 0.2;
  if (titleMatches.length >= 2) confidence += 0.15;
  if (providerMatches.length > 0) confidence += 0.1;
  if (isLikelyDirectReply) confidence += 0.08;
  return {
    messageId: '',
    subject,
    from,
    snippet,
    confidence: Math.min(confidence, 0.98),
    signals,
  };
}

const PER_JOB_GMAIL_DEADLINE_MS = 8_000;

export async function findGmailConfirmationForJob(
  user: Pick<User, 'id' | 'google_sub' | 'gmail_refresh_token'>,
  job: CandidateJob,
): Promise<GmailConfirmationMatch | null> {
  const deadline = Date.now() + PER_JOB_GMAIL_DEADLINE_MS;
  const seen = new Set<string>();
  let best: GmailConfirmationMatch | null = null;
  for (const query of queriesFor(job)) {
    if (Date.now() > deadline) break;
    const hits = await searchGmailMessages(user, query, 5);
    for (const hit of hits) {
      if (Date.now() > deadline) break;
      if (seen.has(hit.id)) continue;
      seen.add(hit.id);
      const summary = await getGmailMessageSummary(user, hit.id);
      const message = await getGmailMessageText(user, hit.id).catch(() => ({ ...summary, text: summary.snippet ?? '' }));
      const scored = scoreMessage(job, message);
      if (!scored) continue;
      const match = { ...scored, messageId: message.id, threadId: message.threadId };
      if (!best || match.confidence > best.confidence) best = match;
    }
    if (best && best.confidence >= 0.85) break;
  }
  return best && best.confidence >= 0.78 ? best : null;
}

async function findGmailConfirmationsForJobs(
  user: Pick<User, 'id' | 'google_sub' | 'gmail_refresh_token' | 'gmail_last_sweep_at'>,
  jobs: CandidateJob[],
): Promise<Map<string, GmailConfirmationMatch>> {
  const matches = new Map<string, GmailConfirmationMatch>();
  if (jobs.length === 0) return matches;

  // Incremental cursor: only fetch messages since the last sweep. On the very
  // first run (no cursor) or when the cursor is older than 45 days, fall back
  // to a 45-day window so we don't miss anything but also don't scan forever.
  let dateFilter = 'newer_than:45d';
  const lastSweep = user.gmail_last_sweep_at;
  if (lastSweep) {
    const ageDays = (Date.now() - new Date(lastSweep).getTime()) / (24 * 60 * 60 * 1000);
    if (ageDays <= 45) {
      const d = new Date(lastSweep);
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      dateFilter = `after:${yyyy}/${mm}/${dd}`;
    }
  }

  // One inbox scan per account replaces many nearly identical Gmail searches
  // per job. This is both faster and much less likely to hit Gmail quotas.
  const hits = await searchGmailMessages(
    user,
    `${dateFilter} {ansökan application applied mottagit mottagen received submitted}`,
    100,
  );
  const messages = [];
  for (const hit of hits) {
    const summary = await getGmailMessageSummary(user, hit.id);
    const message = await getGmailMessageText(user, hit.id).catch(() => ({ ...summary, text: summary.snippet ?? '' }));
    messages.push(message);
  }

  const candidates: Array<{ jobId: string; match: GmailConfirmationMatch }> = [];
  for (const job of jobs) {
    for (const message of messages) {
      const scored = scoreMessage(job, message);
      if (!scored || scored.confidence < 0.78) continue;
      candidates.push({
        jobId: job.id,
        match: { ...scored, messageId: message.id, threadId: message.threadId },
      });
    }
  }

  // A Gmail receipt is evidence for exactly one application. Allocate the
  // strongest identity pair first so a generic subject cannot verify several
  // similar retail/sales jobs in the same sweep.
  const usedMessageIds = new Set<string>();
  for (const candidate of candidates.sort((a, b) => b.match.confidence - a.match.confidence)) {
    if (matches.has(candidate.jobId) || usedMessageIds.has(candidate.match.messageId)) continue;
    matches.set(candidate.jobId, candidate.match);
    usedMessageIds.add(candidate.match.messageId);
  }
  return matches;
}

async function markVerifiedFromGmail(job: CandidateJob, match: GmailConfirmationMatch): Promise<void> {
  setTenant(job.user_id);
    const externalRef = `gmail-confirmation:${match.messageId}`;
    const existingOwner = await prisma.submissionIntent.findFirst({
      where: { external_ref: externalRef, status: 'VERIFIED', job_key: { not: job.id } },
      select: { job_key: true },
    });
    if (existingOwner) {
      throw new Error(`Gmail confirmation ${match.messageId} already verifies job ${existingOwner.job_key}`);
    }
    await confirmSubmittedFromExternal(job.id, externalRef);
    const tasks = await prisma.applyTask.findMany({
      where: { job_id: job.id, status: { notIn: [ApplyTaskStatus.SUBMITTED_VERIFIED, ApplyTaskStatus.SKIPPED] } },
      select: { id: true, apply_run_id: true },
    });
    await prisma.$transaction(async (tx) => {
      await tx.job.updateMany({
        where: { id: job.id, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
        data: { status: 'APPLIED', last_error: null, retry_count: 0, next_retry_at: null },
      });
      const application = await tx.application.findFirst({
        where: { job_id: job.id },
        orderBy: { timestamp: 'desc' },
        select: { id: true },
      });
      if (application) {
        await tx.application.update({ where: { id: application.id }, data: { status: 'SUBMITTED' } });
      }
      if (tasks.length > 0) {
        await tx.applyTask.updateMany({
          where: { id: { in: tasks.map((task) => task.id) } },
          data: {
            status: ApplyTaskStatus.SUBMITTED_VERIFIED,
            phase: 'VERIFIED_BY_GMAIL_CONFIRMATION',
            lease_until: null,
            worker_id: null,
            next_attempt_at: null,
            last_error: null,
            stage_report: {
              verifier: 'gmail_confirmation',
              messageId: match.messageId,
              subject: match.subject,
              from: match.from,
              confidence: match.confidence,
              signals: match.signals,
            },
          },
        });
      }
    }, { timeout: 20_000, maxWait: 10_000 });
    await Promise.all([...new Set(tasks.map((task) => task.apply_run_id))].map((runId) => refreshApplyRunCounts(runId)));
    await recordEvent({
      jobKey: job.id,
      type: JobEventType.WORKER_STEP,
      payload: {
        step: 'Verifierad via Gmail-kvitto',
        detail: `${match.subject || 'Bekräftelsemejl'} · ${match.from || 'okänd avsändare'}`,
        confidence: match.confidence,
        signals: match.signals,
        messageId: match.messageId,
      },
      source: 'gmail-confirmation',
    });
}

export async function sweepGmailConfirmations(args: {
  userId?: string;
  jobKey?: string;
  limit?: number;
  dryRun?: boolean;
} = {}): Promise<GmailConfirmationSweepResult> {
  const limit = Math.min(Math.max(args.limit ?? 25, 1), 100);
  const recentWindow = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
  const result: GmailConfirmationSweepResult = {
    checked: 0,
    matched: 0,
    verified: 0,
    skippedNoGmail: 0,
    needsReconnect: [],
    errors: [],
    matches: [],
  };

  const jobs = await runAsOperator(async () =>
    await prisma.job.findMany({
      where: {
        ...(args.userId ? { user_id: args.userId } : {}),
        ...(args.jobKey ? { id: args.jobKey } : {}),
        user_id: args.userId ?? { not: '' },
        OR: [
          { status: 'SUBMIT_UNVERIFIED' },
          // Jobs stuck in APPROVED are mid-inbox-verification (e.g. Teamtailor
          // magic-link). A receipt can arrive later, so keep checking recent ones.
          { status: 'APPROVED', updated_at: { gte: recentWindow } },
          // Email applications are "sent" once Gmail accepts the message, but the
          // employer/portal receipt can arrive later. Keep sweeping recent email
          // applications so the UI can distinguish "sent" from "employer confirmed".
          { status: 'APPLIED', apply_method: 'EMAIL', updated_at: { gte: recentWindow } },
        ],
      },
      orderBy: { updated_at: 'desc' },
      take: limit,
      select: {
        id: true,
        user_id: true,
        title: true,
        company: true,
        apply_target: true,
        url: true,
        updated_at: true,
      },
    }),
  );

  const alreadyConfirmed = await runAsOperator(async () =>
    await prisma.jobEvent.findMany({
      where: {
        job_key: { in: jobs.map((job) => job.id) },
        type: JobEventType.WORKER_STEP,
        source: 'gmail-confirmation',
      },
      select: { job_key: true },
    }),
  );
  const revokedConfirmations = await runAsOperator(async () =>
    await prisma.jobEvent.findMany({
      where: {
        job_key: { in: jobs.map((job) => job.id) },
        type: JobEventType.WORKER_STEP,
        source: 'gmail-confirmation-correction',
      },
      select: { job_key: true },
    }),
  );
  const revokedJobs = new Set(revokedConfirmations.map((event) => event.job_key));
  const alreadyConfirmedJobs = new Set(
    alreadyConfirmed.map((event) => event.job_key).filter((jobKey) => !revokedJobs.has(jobKey)),
  );
  const candidates = jobs.filter((job) => !alreadyConfirmedJobs.has(job.id));

  const users = await runAsOperator(async () =>
    await prisma.user.findMany({
      where: { id: { in: [...new Set(candidates.map((job) => job.user_id))] } },
      select: { id: true, google_sub: true, email: true, gmail_email: true, gmail_refresh_token: true, gmail_last_sweep_at: true },
    }),
  );
  const byUser = new Map(users.map((user) => [user.id, user]));
  const reconnectReported = new Set<string>();

  const jobsByUser = new Map<string, CandidateJob[]>();
  for (const job of candidates) {
    const list = jobsByUser.get(job.user_id) ?? [];
    list.push(job);
    jobsByUser.set(job.user_id, list);
  }

  for (const [userId, userJobs] of jobsByUser) {
    setTenant(userId);
    const user = byUser.get(userId);
    if (!user || !(await gmailCredentialFor(user))) {
      result.checked += userJobs.length;
      result.skippedNoGmail += userJobs.length;
      await reportSweepHeartbeat(userId, 'DEGRADED', false, 'GMAIL_NOT_CONNECTED', { checked: userJobs.length, verified: 0 });
      continue;
    }
    try {
      let batchMatches: Map<string, GmailConfirmationMatch>;
      if (args.jobKey) {
        batchMatches = new Map();
        const targetedMatch = await findGmailConfirmationForJob(user, userJobs[0]);
        if (targetedMatch) batchMatches.set(args.jobKey, targetedMatch);
      } else {
        batchMatches = await findGmailConfirmationsForJobs(user, userJobs);
      }
      for (const job of userJobs) {
        result.checked += 1;
        const match = batchMatches.get(job.id);
        if (!match) continue;
        result.matched += 1;
        result.matches.push({ jobKey: job.id, title: job.title, company: job.company, match, dryRun: Boolean(args.dryRun) });
        if (!args.dryRun) {
          await markVerifiedFromGmail(job, match);
          result.verified += 1;
        }
      }
      // Update the incremental cursor so the next sweep only fetches new messages.
      if (!args.dryRun && result.checked > 0) {
        await runAsOperator(async () =>
          prisma.user.update({ where: { id: userId }, data: { gmail_last_sweep_at: new Date() } }),
        ).catch(() => {});
      }
      await reportSweepHeartbeat(userId, 'HEALTHY', true, null, {
        checked: userJobs.length,
        matched: [...batchMatches.keys()].length,
        verified: args.dryRun ? 0 : [...batchMatches.keys()].length,
        dryRun: Boolean(args.dryRun),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await reportSweepHeartbeat(userId, 'DEGRADED', false, message, { checked: userJobs.length, verified: 0 });
      if (error instanceof GmailSendError && error.reason === 'permission_denied') {
        if (!reconnectReported.has(user.id)) {
          reconnectReported.add(user.id);
          result.needsReconnect.push({ userId: user.id, email: user.email ?? user.gmail_email ?? null, reason: error.message });
        }
        continue;
      }
      if (error instanceof GmailSendError && error.reason === 'service_disabled') {
        result.errors.push({ message: error.message });
        continue;
      }
      result.errors.push({ message: error instanceof Error ? error.message : String(error) });
    }
  }

  return result;
}
