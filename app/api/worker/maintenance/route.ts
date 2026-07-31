import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, runWithTenant, setOperator } from '@/lib/tenant';
import { ApplyTaskStatus, backfillApprovedApplyTasks, refreshApplyRunCounts } from '@/lib/apply/run';
import { findInboxVerification } from '@/lib/apply/gmail-verification';
import { GmailSendError } from '@/lib/apply/gmail';
import { gmailCredentialFor } from '@/lib/gmail-credentials';
import { resolveWaitpoint, WaitpointNotOpenError } from '@/lib/waitpoint';
import { recordEvent, JobEventType } from '@/lib/events';
import {
  APPLY_TOTAL_MAX_ATTEMPTS,
  nextApplyPhaseAttempt,
} from '@/lib/apply/retry-policy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LEASE_MS = 15 * 60 * 1000;
const VERIFICATION_LABEL = 'Verifieringskod eller magic link från e-post/SMS';

function promptObject(prompt: unknown): { provider?: string | null; applyUrl?: string | null } {
  return prompt && typeof prompt === 'object' && !Array.isArray(prompt)
    ? prompt as { provider?: string | null; applyUrl?: string | null }
    : {};
}

function promptText(prompt: unknown): string {
  try {
    return JSON.stringify(prompt ?? {}).toLowerCase();
  } catch {
    return '';
  }
}

function isInboxVerificationWaitpoint(prompt: unknown): boolean {
  return /email_or_2fa|2fa|mfa|verification|verifier|bekräft|e-?post|sms|kod|code|magic link/.test(promptText(prompt));
}

/**
 * Small, safe maintenance sweep for the Railway worker.
 *
 * Claim also sweeps stale leases, but tying recovery only to claim means a quiet
 * queue can leave stale run counters / orphan rows visible. This route is
 * idempotent and conservative: it only requeues expired worker-owned states and
 * refreshes ApplyRun projections.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  let body: { limit?: number; dryRun?: boolean } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const now = new Date();
  const limit = Math.min(Math.max(Number(body.limit ?? 100), 1), 500);
  const dryRun = body.dryRun === true;
  const staleBefore = new Date(now.getTime() - LEASE_MS);

  const result = await runAsOperator(async () => {
    // Legacy APPROVED rows are diagnostic only. Automatically turning them
    // into executable browser work would bypass the canonical command,
    // current autonomy policy and explicit queue selection.
    const durableBackfill = await backfillApprovedApplyTasks({ limit, dryRun: true });
    const staleTasks = await prisma.applyTask.findMany({
      where: {
        status: { in: [ApplyTaskStatus.BROWSER_RUNNING, ApplyTaskStatus.PREPARING] },
        OR: [
          { lease_until: { lt: now } },
          { phase_deadline_at: { lt: now } },
          { lease_until: null, updated_at: { lt: staleBefore } },
        ],
      },
      select: {
        id: true,
        apply_run_id: true,
        attempt_count: true,
        attempt_phase: true,
        phase_attempt_count: true,
      },
      take: limit,
    });

    const staleIntentJobs = await prisma.submissionIntent.findMany({
      where: {
        status: { in: ['IN_FLIGHT', 'RECOVERING'] },
        in_flight_at: { lt: new Date(now.getTime() - 30 * 60 * 1000) },
        verified_at: null,
      },
      select: { id: true, job_key: true },
      take: limit,
    });

    const inboxWaitpoints = await prisma.waitpoint.findMany({
      where: {
        status: 'OPEN',
        kind: 'ANSWER_QUESTION',
      },
      orderBy: { created_at: 'asc' },
      select: { id: true, job_key: true, prompt: true, created_at: true },
      take: Math.min(limit, 50),
    });
    const inboxCandidates = inboxWaitpoints.filter((wp) => isInboxVerificationWaitpoint(wp.prompt));

    if (!dryRun) {
      for (const task of staleTasks) {
        const phaseAttempt = nextApplyPhaseAttempt(task.attempt_phase, task.phase_attempt_count, 'WORKER_STAGNATED');
        const exhausted = phaseAttempt.exhausted || task.attempt_count >= APPLY_TOTAL_MAX_ATTEMPTS;
        await prisma.applyTask.update({
          where: { id: task.id },
          data: {
            status: exhausted ? ApplyTaskStatus.FAILED : ApplyTaskStatus.RETRY_SCHEDULED,
            phase: exhausted ? 'WORKER_STAGNATION_EXHAUSTED' : 'WORKER_STAGNATION_RETRY',
            attempt_phase: phaseAttempt.phase,
            phase_attempt_count: phaseAttempt.count,
            phase_deadline_at: null,
            lease_until: null,
            worker_id: null,
            next_attempt_at: exhausted ? null : now,
            last_error: exhausted
              ? 'Worker made no progress in this phase after three attempts'
              : 'Worker progress deadline expired; task recovered for retry',
          },
        });
      }

      await prisma.submissionIntent.updateMany({
        where: { id: { in: staleIntentJobs.map((intent) => intent.id) } },
        data: {
          status: 'RECOVERING',
          last_error: 'Osäker in-flight submit väntar på portal- eller Gmail-verifiering; får inte blindskickas igen.',
        },
      });
    }

    const inboxSweep = {
      checked: inboxCandidates.length,
      found: 0,
      requeued: 0,
      skippedNoGmail: 0,
      needsReconnect: [] as { userId: string; email: string | null; reason: string }[],
      errors: [] as { waitpointId: string; jobKey: string; error: string }[],
    };

    if (!dryRun && inboxCandidates.length > 0) {
      const jobs = await prisma.job.findMany({
        where: { id: { in: [...new Set(inboxCandidates.map((wp) => wp.job_key))] } },
        select: { id: true, user_id: true, title: true, company: true, apply_target: true, url: true },
      });
      const jobsById = new Map(jobs.map((job) => [job.id, job]));
      const users = await prisma.user.findMany({
        where: { id: { in: [...new Set(jobs.map((job) => job.user_id))] } },
        select: { id: true, google_sub: true, email: true, gmail_email: true, gmail_refresh_token: true },
      });
      const usersById = new Map(users.map((user) => [user.id, user]));

      for (const wp of inboxCandidates) {
        const job = jobsById.get(wp.job_key);
        const user = job ? usersById.get(job.user_id) : null;
        if (!job || !user) {
          inboxSweep.errors.push({ waitpointId: wp.id, jobKey: wp.job_key, error: job ? 'user_not_found' : 'job_not_found' });
          continue;
        }
        if (!(await gmailCredentialFor(user))) {
          inboxSweep.skippedNoGmail += 1;
          continue;
        }

        try {
          const prompt = promptObject(wp.prompt);
          const applyUrl = prompt.applyUrl ?? job.apply_target ?? job.url ?? null;
          const verification = await findInboxVerification(user, {
            provider: prompt.provider,
            company: job.company,
            jobTitle: job.title,
            applyUrl,
            expectedEmail: user.gmail_email ?? user.email,
            createdAfter: wp.created_at,
          });
          if (!verification.found) continue;
          const value = verification.kind === 'magic_link' ? verification.magicLink : verification.code;
          if (!value) continue;

          await runWithTenant(user.id, async () => {
            try {
              await resolveWaitpoint({
                id: wp.id,
                resolution: {
                  confirmed: true,
                  mode: 'maintenance_inbox_verification_found',
                  provider: prompt.provider ?? null,
                  messageId: verification.messageId,
                  subject: verification.subject,
                  from: verification.from,
                  kind: verification.kind,
                  answers: [{ label: VERIFICATION_LABEL, value: value.slice(0, 500), transient: true }],
                },
              });
            } catch (error) {
              if (!(error instanceof WaitpointNotOpenError && error.currentStatus === 'RESOLVED')) throw error;
            }

            const tasks = await prisma.applyTask.findMany({
              where: {
                job_id: wp.job_key,
                status: {
                  in: [
                    ApplyTaskStatus.QUEUED,
                    ApplyTaskStatus.PREPARING,
                    ApplyTaskStatus.BROWSER_RUNNING,
                    ApplyTaskStatus.BLOCKED_HUMAN,
                    ApplyTaskStatus.FAILED,
                    ApplyTaskStatus.RETRY_SCHEDULED,
                  ],
                },
              },
              select: { id: true, apply_run_id: true },
            });
            if (tasks.length > 0) {
              await prisma.applyTask.updateMany({
                where: { id: { in: tasks.map((task) => task.id) } },
                data: {
                  status: ApplyTaskStatus.QUEUED,
                  phase: 'MAINTENANCE_INBOX_VERIFICATION_FOUND',
                  next_attempt_at: new Date(),
                  lease_until: null,
                  worker_id: null,
                  last_error: null,
                },
              });
              await Promise.all([...new Set(tasks.map((task) => task.apply_run_id))].map((runId) => refreshApplyRunCounts(runId)));
            }
            await prisma.job.updateMany({
              where: { id: wp.job_key, status: { notIn: ['APPLIED', 'REJECTED', 'DISCARDED'] } },
              data: { status: 'APPROVED', last_error: null, next_retry_at: null },
            });
            await recordEvent({
              jobKey: wp.job_key,
              type: JobEventType.QUEUED,
              payload: {
                reason: 'maintenance_inbox_verification_found',
                waitpointId: wp.id,
                verificationKind: verification.kind,
                requeued: tasks.length,
              },
              source: 'system',
            });
            inboxSweep.requeued += tasks.length;
          });
          inboxSweep.found += 1;
        } catch (error) {
          if (error instanceof GmailSendError && error.reason === 'permission_denied') {
            inboxSweep.needsReconnect.push({ userId: user.id, email: user.email ?? user.gmail_email ?? null, reason: error.message });
          } else {
            inboxSweep.errors.push({
              waitpointId: wp.id,
              jobKey: wp.job_key,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    }

    const runIds = [
      ...new Set([
        ...staleTasks.map((task) => task.apply_run_id),
        ...(await prisma.applyRun.findMany({
          where: { status: { in: ['RUNNING', 'PAUSED'] } },
          select: { id: true },
          take: 50,
        })).map((run) => run.id),
      ]),
    ];

    if (!dryRun) {
      await Promise.all(runIds.map((runId) => refreshApplyRunCounts(runId).catch(() => null)));
    }

    return {
      durableBackfill,
      staleTasks: staleTasks.length,
      staleSubmissionIntents: staleIntentJobs.length,
      refreshedRuns: runIds.length,
      inboxVerification: inboxSweep,
    };
  });

  return NextResponse.json({ success: true, dryRun, ...result });
}
