import { NextResponse } from 'next/server';
import { Prisma, type User } from '@prisma/client';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { parsePreferences } from '@/lib/preferences';
import {
  syncCandidateMemory,
  verifiedApplicationProfile,
  verifiedCandidateSnapshot,
} from '@/lib/profile-memory';
import { ensureApplyAccountCredentials, ensurePortalAccountCredentials } from '@/lib/apply-account';
import { ApplyTaskStatus } from '@/lib/apply/run';
import { canSubmit, getAutonomyPolicy, policyHash as autonomyPolicyHash } from '@/lib/autonomy/policy';
import {
  APPLY_PHASE_TIMEOUT_MS,
  APPLY_TOTAL_MAX_ATTEMPTS,
  nextApplyPhaseAttempt,
} from '@/lib/apply/retry-policy';
import { openTaskBoundTransientAnswers } from '@/lib/apply/transient-answer';
import { hashVerifiedCandidateSnapshot } from '@/lib/apply/snapshot-hashes';
import { submissionDocumentHash } from '@/lib/apply/document-snapshot';
import { resolveCurrentCvUpload } from '@/lib/apply/cv-artifact';
import {
  bindResolvedSubmitPreauthorization,
  hasExactSubmitAttemptBinding,
} from '@/lib/apply/submit-waitpoint-binding';
import { openRouterKeychainRef } from '@/lib/openrouter';
import { inProfileQuietHours } from '@/lib/profile-schedule';
import { encryptSecret } from '@/lib/crypto';
import { groundedJobContentHash } from '@/lib/grounded-documents';
import { encodeCapability, issueEngineCapability, STAGEHAND_PILOT_VERSION, SKYVERN_PILOT_VERSION } from '@/lib/engine-capability';
import { releaseId } from '@/lib/release-identity';
import { AUTONOMY_POLICY_VERSION } from '@/lib/autonomy/policy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LEASE_MS = 15 * 60 * 1000;
const INITIAL_CAPABILITY_LIFETIME_MS = 15 * 60 * 1000;
const UNSAFE_RECOVERY_ENGINES = new Set(['stagehand', 'skyvern']);
const TERMINAL_AGENT_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN_EXTERNAL_STATE']);

export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  const now = new Date();
  const workerId = req.headers.get('x-worker-id') || 'railway-worker';
  const limit = Math.min(
    Math.max(Number(new URL(req.url).searchParams.get('limit') ?? '10'), 1),
    10,
  );

  await runAsOperator(async () => {
    // A BROWSER_RUNNING task with a NULL lease is orphaned (lease expired mid-run,
    // the update route re-set BROWSER_RUNNING without re-arming the lease, then the
    // worker died) — sweep those too once they're a lease window old, or they hang forever.
    const stale = await prisma.applyTask.findMany({
      where: {
        status: ApplyTaskStatus.BROWSER_RUNNING,
        OR: [
          { lease_until: { lt: now } },
          { phase_deadline_at: { lt: now } },
          {
            lease_until: null,
            updated_at: { lt: new Date(now.getTime() - LEASE_MS) },
          },
        ],
      },
      select: {
        id: true,
        attempt_count: true,
        attempt_phase: true,
        phase_attempt_count: true,
        externalAgentRuns: { select: { engine: true, status: true } },
      },
      take: 50,
    });
    for (const task of stale) {
      // Crash recovery is not safe for tasks that were delegated to an external
      // agent (Stagehand/Skyvern): the host cannot observe the external state and
      // a blind retry could produce a duplicate or account-creation side effect.
      const unsafeAgentRun = task.externalAgentRuns.find((r) =>
        UNSAFE_RECOVERY_ENGINES.has(r.engine.toLowerCase()) &&
        !TERMINAL_AGENT_STATUSES.has(r.status),
      );
      if (unsafeAgentRun) {
        await prisma.applyTask.updateMany({
          where: { id: task.id, status: ApplyTaskStatus.BROWSER_RUNNING },
          data: {
            status: ApplyTaskStatus.FAILED,
            phase: 'UNSAFE_ENGINE_RECOVERY_BLOCKED',
            attempt_phase: 'WORKER_STAGNATED',
            phase_attempt_count: task.phase_attempt_count + 1,
            phase_deadline_at: null,
            lease_until: null,
            worker_id: null,
            next_attempt_at: null,
            last_error: `Crash recovery blocked for ${unsafeAgentRun.engine} run; the host cannot verify external state before retry`,
          },
        });
        continue;
      }
      const phaseAttempt = nextApplyPhaseAttempt(task.attempt_phase, task.phase_attempt_count, 'WORKER_STAGNATED');
      const exhausted = phaseAttempt.exhausted || task.attempt_count >= APPLY_TOTAL_MAX_ATTEMPTS;
      await prisma.applyTask.updateMany({
        where: { id: task.id, status: ApplyTaskStatus.BROWSER_RUNNING },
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

    // Keep queue state truthful. Tasks at the retry ceiling used to remain
    // QUEUED forever even though the claim query could never select them.
    await prisma.applyTask.updateMany({
      where: {
        status: { in: [ApplyTaskStatus.QUEUED, ApplyTaskStatus.RETRY_SCHEDULED] },
        attempt_count: { gte: APPLY_TOTAL_MAX_ATTEMPTS },
      },
      data: {
        status: ApplyTaskStatus.FAILED,
        phase: 'TOTAL_ATTEMPT_SAFETY_LIMIT',
        lease_until: null,
        worker_id: null,
        next_attempt_at: null,
        last_error: 'Global safety limit reached after repeated failures across several phases',
      },
    });
  });

  const tasks = await prisma.applyTask.findMany({
    where: {
      user_id: { not: '' },
      status: { in: [ApplyTaskStatus.QUEUED, ApplyTaskStatus.RETRY_SCHEDULED] },
      OR: [{ next_attempt_at: null }, { next_attempt_at: { lte: now } }],
      attempt_count: { lt: APPLY_TOTAL_MAX_ATTEMPTS },
      AND: [{
        OR: [
          { applyRun: { autopilot_run_id: null } },
          { applyRun: { autopilotRun: { status: 'RUNNING' } } },
        ],
      }],
    },
    orderBy: [{ updated_at: 'asc' }],
    // Scan beyond one tenant's queue so a profile in quiet hours cannot starve
    // another profile. This is an internal fairness window, not a result cap.
    take: 200,
  });
  const taskJobs = await prisma.job.findMany({
    where: { id: { in: [...new Set(tasks.map((task) => task.job_id))] } },
    select: {
      id: true,
      status: true,
      apply_method: true,
      apply_target: true,
      url: true,
      company: true,
    },
  });
  const taskJobById = new Map(taskJobs.map((job) => [job.id, job]));

  // Portals (by company) the owner must connect a session for — skip their sibling
  // jobs instead of grinding the same login/CAPTCHA wall, and keep flowing to others.
  const taskOwners = await prisma.user.findMany({
    where: { id: { in: [...new Set(tasks.map((t) => t.user_id).filter((x): x is string => Boolean(x)))] } },
    select: { id: true, preferences_json: true },
  });
  const preferencesByUser = new Map(
    taskOwners.map((owner) => [owner.id, parsePreferences(owner.preferences_json)]),
  );
  const sessionNeededByUser = new Map(
    taskOwners.map((owner) => [
      owner.id,
      new Set((preferencesByUser.get(owner.id)?.apply_session_needed ?? []).map((company) => company.toLowerCase())),
    ]),
  );

  const claimed: typeof tasks = [];
  const usedProviders = new Set<string>();
  const usedUsers = new Set<string>();
  // Batch park non-claimable tasks instead of issuing one UPDATE per row.
  const parkGroups = new Map<string, { ids: string[]; data: Prisma.ApplyTaskUpdateManyMutationInput }>();
  const claimCandidates: typeof tasks = [];
  for (const task of tasks) {
    const ownerPreferences = task.user_id ? preferencesByUser.get(task.user_id) : null;
    if (ownerPreferences && inProfileQuietHours(ownerPreferences.quiet_hours, now)) {
      // Keep it queued. Other profiles are still eligible in the same tick.
      continue;
    }
    const taskJob = taskJobById.get(task.job_id);
    // Portal needs a session the user hasn't connected → don't run the browser and
    // hit the same wall; park it (BLOCKED_HUMAN) and move on to applyable jobs.
    const company = (taskJob?.company ?? '').toLowerCase();
    if (company && task.user_id && sessionNeededByUser.get(task.user_id)?.has(company)) {
      const key = 'BLOCKED_HUMAN|PORTAL_SESSION_NEEDED';
      const group = parkGroups.get(key) ?? { ids: [], data: { status: ApplyTaskStatus.BLOCKED_HUMAN, phase: 'PORTAL_SESSION_NEEDED', lease_until: null, worker_id: null, next_attempt_at: null, last_error: 'Väntar på att du kopplar din inloggning för den här portalen' } };
      group.ids.push(task.id);
      parkGroups.set(key, group);
      continue;
    }
    // SUBMIT_UNVERIFIED jobs are also non-claimable: a submit was clicked without
    // confirmation, so an automatic re-run risks a duplicate application. A human
    // force-resume resets the job to APPROVED first, which re-enables claiming.
    const hasRunnableTarget =
      taskJob?.apply_method &&
      ['FORM', 'EXTERNAL'].includes(taskJob.apply_method) &&
      Boolean(taskJob.apply_target || taskJob.url);
    if (
      !taskJob ||
      ['APPLIED', 'REJECTED', 'DISCARDED', 'SUBMIT_UNVERIFIED'].includes(
        taskJob.status,
      ) ||
      !hasRunnableTarget
    ) {
      const parkStatus =
        taskJob?.status === 'APPLIED'
          ? ApplyTaskStatus.SUBMITTED_VERIFIED
          : taskJob?.status === 'SUBMIT_UNVERIFIED'
            ? ApplyTaskStatus.SUBMIT_UNVERIFIED
            : ApplyTaskStatus.SKIPPED;
      const phase =
        taskJob?.status === 'APPLIED'
          ? 'JOB_ALREADY_APPLIED'
          : taskJob?.status === 'SUBMIT_UNVERIFIED'
            ? 'JOB_SUBMIT_UNVERIFIED_PARKED'
            : !taskJob
              ? 'JOB_NOT_FOUND'
              : !taskJob.apply_method ||
                  !['FORM', 'EXTERNAL'].includes(taskJob.apply_method)
                ? 'JOB_APPLY_METHOD_NOT_BROWSER_RUNNABLE'
                : 'JOB_APPLY_URL_MISSING';
      const lastError = !taskJob
        ? 'Job row was not found for apply task'
        : !hasRunnableTarget
          ? 'Apply task is not browser-runnable: missing FORM/EXTERNAL method or application URL'
          : null;
      const key = `${parkStatus}|${phase}|${lastError ?? ''}`;
      const group = parkGroups.get(key) ?? { ids: [], data: { status: parkStatus, phase, lease_until: null, worker_id: null, next_attempt_at: null, last_error: lastError } };
      group.ids.push(task.id);
      parkGroups.set(key, group);
      continue;
    }
    claimCandidates.push(task);
  }

  await Promise.all(
    [...parkGroups.values()].map((group) =>
      group.ids.length > 0
        ? prisma.applyTask.updateMany({ where: { id: { in: group.ids } }, data: group.data }).catch(() => {})
        : Promise.resolve(),
    ),
  );

  for (const task of claimCandidates) {
    if (claimed.length >= limit) break;
    const provider = task.provider || 'Generic';
    if (usedProviders.has(provider)) continue;
    if (task.user_id && usedUsers.has(task.user_id)) continue;
    const fresh = await prisma.$transaction(async (tx) => {
      const resumePhase = task.phase === 'INBOX_VERIFICATION_FOUND' || task.phase === 'MAINTENANCE_INBOX_VERIFICATION_FOUND'
        ? task.phase
        : 'CLAIMED';
      const updated = await tx.applyTask.updateMany({
        where: {
          id: task.id,
          user_id: task.user_id,
          status: {
            in: [ApplyTaskStatus.QUEUED, ApplyTaskStatus.RETRY_SCHEDULED],
          },
          attempt_count: task.attempt_count,
          cancel_epoch: task.cancel_epoch,
        },
        data: {
          status: ApplyTaskStatus.BROWSER_RUNNING,
          phase: resumePhase,
          worker_id: workerId,
          lease_until: new Date(Date.now() + LEASE_MS),
          phase_started_at: now,
          phase_deadline_at: new Date(Date.now() + APPLY_PHASE_TIMEOUT_MS),
          last_progress_at: now,
          attempt_count: { increment: 1 },
        },
      });
      if (updated.count !== 1) return null;

      const claimedTask = await tx.applyTask.findUnique({
        where: { id: task.id },
      });
      if (!claimedTask?.user_id) return null;

      const submitWaitpoints = await tx.waitpoint.findMany({
        where: {
          user_id: claimedTask.user_id,
          job_key: claimedTask.job_id,
          kind: 'CONFIRM_SUBMIT',
          status: 'RESOLVED',
          OR: [{ expires_at: null }, { expires_at: { gt: now } }],
        },
        orderBy: { resolved_at: 'desc' },
        select: { id: true, prompt: true, resolution: true },
        take: 20,
      });
      const binding = {
        taskId: claimedTask.id,
        attemptCount: claimedTask.attempt_count,
        cancelEpoch: claimedTask.cancel_epoch,
      };
      for (const waitpoint of submitWaitpoints) {
        const boundPrompt = bindResolvedSubmitPreauthorization(
          waitpoint.prompt,
          waitpoint.resolution,
          binding,
        );
        if (!boundPrompt) continue;
        if (!hasExactSubmitAttemptBinding(waitpoint.prompt, binding)) {
          const bound = await tx.waitpoint.updateMany({
            where: {
              id: waitpoint.id,
              user_id: claimedTask.user_id,
              job_key: claimedTask.job_id,
              kind: 'CONFIRM_SUBMIT',
              status: 'RESOLVED',
            },
            data: { prompt: boundPrompt as Prisma.InputJsonValue },
          });
          if (bound.count !== 1) continue;
        }
        break;
      }
      return claimedTask;
    });
    if (fresh) {
      usedProviders.add(provider);
      if (task.user_id) usedUsers.add(task.user_id);
      claimed.push(fresh);
    }
  }

  const jobs = await prisma.job.findMany({
    where: {
      id: { in: claimed.map((t) => t.job_id) },
      apply_method: { in: ['FORM', 'EXTERNAL'] },
      OR: [{ apply_target: { not: null } }, { url: { not: '' } }],
    },
    select: {
      id: true,
      title: true,
      company: true,
      description: true,
      apply_target: true,
      url: true,
      user_id: true,
    },
  });
  const returnedJobIds = new Set(jobs.map((job) => job.id));
  const claimedWithoutJob = claimed.filter(
    (task) => !returnedJobIds.has(task.job_id),
  );
  if (claimedWithoutJob.length > 0) {
    await prisma.applyTask
      .updateMany({
        where: { id: { in: claimedWithoutJob.map((task) => task.id) } },
        data: {
          status: ApplyTaskStatus.SKIPPED,
          phase: 'CLAIMED_JOB_FILTERED_OUT',
          lease_until: null,
          worker_id: null,
          next_attempt_at: null,
          last_error:
            'Claimed task had no runnable browser job after filtering',
        },
      })
      .catch(() => {});
  }
  const submissionIntents = await prisma.submissionIntent.findMany({
    where: { job_key: { in: jobs.map((j) => j.id) } },
    select: { job_key: true, created_at: true },
  });
  const submissionStartedAtByJob = new Map(
    submissionIntents.map((si) => [si.job_key, si.created_at.toISOString()]),
  );

  const [resolvedAnswers, confirmedSubmit] = await Promise.all([
    prisma.waitpoint.findMany({
      where: {
        job_key: { in: jobs.map((j) => j.id) },
        status: 'RESOLVED',
        kind: 'ANSWER_QUESTION',
        expires_at: { gt: now },
      },
      orderBy: { resolved_at: 'desc' },
      select: { id: true, job_key: true, prompt: true, resolution: true },
      take: 100,
    }),
    prisma.waitpoint.findMany({
      where: {
        user_id: { in: jobs.map((j) => j.user_id) },
        job_key: { in: jobs.map((j) => j.id) },
        status: 'RESOLVED',
        kind: 'CONFIRM_SUBMIT',
        OR: [{ expires_at: null }, { expires_at: { gt: now } }],
      },
      select: { job_key: true, prompt: true, resolution: true },
      take: 100,
    }),
  ]);
  const applyRuns = await prisma.applyRun.findMany({
    where: { id: { in: [...new Set(claimed.map((task) => task.apply_run_id))] } },
    select: { id: true, autopilot_run_id: true, mode: true },
  });
  const autopilotRunByApplyRun = new Map(applyRuns.map((run) => [run.id, run.autopilot_run_id]));
  const prepareOnlyByApplyRun = new Map(applyRuns.map((run) => [run.id, run.mode === 'PREPARE_ONLY']));
  const claimedTaskByJob = new Map(claimed.map((task) => [task.job_id, task]));
  const confirmed = new Set(
    confirmedSubmit
      .filter((waitpoint) => {
        const task = claimedTaskByJob.get(waitpoint.job_key);
        return Boolean(
          task
          && waitpoint.resolution
          && typeof waitpoint.resolution === 'object'
          && !Array.isArray(waitpoint.resolution)
          && (waitpoint.resolution as Record<string, unknown>).confirmed === true
          && hasExactSubmitAttemptBinding(waitpoint.prompt, {
            taskId: task.id,
            attemptCount: task.attempt_count,
            cancelEpoch: task.cancel_epoch,
          }),
        );
      })
      .map((waitpoint) => waitpoint.job_key),
  );
  const transientAnswersByJob = new Map<string, Record<string, string>>();
  for (const wp of resolvedAnswers) {
    if (transientAnswersByJob.has(wp.job_key)) continue;
    const task = claimedTaskByJob.get(wp.job_key);
    if (!task) continue;
    const opened = openTaskBoundTransientAnswers({
      prompt: wp.prompt,
      resolution: wp.resolution,
      taskId: task.id,
      attemptCount: task.attempt_count,
    });
    if (!opened) continue;
    const consumed = await prisma.waitpoint.updateMany({
      where: { id: wp.id, status: 'RESOLVED' },
      data: {
        status: 'EXPIRED',
        resolution: {
          confirmed: true,
          consumed: true,
          consumedAt: now.toISOString(),
          taskId: task.id,
          attemptCount: task.attempt_count,
          answeredLabels: opened.labels,
        } as Prisma.InputJsonValue,
      },
    });
    if (consumed.count === 1 && Object.keys(opened.values).length > 0) {
      transientAnswersByJob.set(wp.job_key, opened.values);
      // Any older resolved answer for this task is stale once the newest
      // one-use payload is consumed. Persistent facts have already been copied
      // into CandidateAnswer.
      await prisma.waitpoint.updateMany({
        where: {
          id: { not: wp.id },
          job_key: wp.job_key,
          kind: 'ANSWER_QUESTION',
          status: 'RESOLVED',
        },
        data: {
          status: 'EXPIRED',
          resolution: {
            consumed: false,
            invalidated: true,
            reason: 'superseded_by_newer_task_bound_answer',
          } as Prisma.InputJsonValue,
        },
      });
    }
  }
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const owners = await prisma.user.findMany({
    where: { id: { in: [...new Set(jobs.map((j) => j.user_id))] } },
    select: {
      id: true,
      name: true,
      email: true,
      gmail_email: true,
      cv_text: true,
      cv_filename: true,
      cv_mime: true,
      cv_file: true,
      preferences_json: true,
      default_provider: true,
      default_model: true,
      premium_model: true,
    },
  });
  const modelKeyOwners = new Set((await prisma.apiKey.findMany({
    where: {
      user_id: { in: owners.map((owner) => owner.id) },
      provider: 'openrouter',
      is_active: true,
    },
    select: { user_id: true, ciphertext: true },
  })).filter((row) => row.ciphertext === openRouterKeychainRef(row.user_id)).map((row) => row.user_id));
  const applicationDocuments = await prisma.application.findMany({
    where: {
      user_id: { in: owners.map((owner) => owner.id) },
      job_id: { in: jobs.map((job) => job.id) },
    },
    orderBy: { timestamp: 'desc' },
    select: {
      job_id: true,
      cover_letter: true,
      critique_json: true,
    },
  });
  const applicationDocumentByJob = new Map<string, typeof applicationDocuments[number]>();
  for (const document of applicationDocuments) {
    if (!applicationDocumentByJob.has(document.job_id)) {
      applicationDocumentByJob.set(document.job_id, document);
    }
  }
  const prefsEntries = await Promise.all(
    owners.map(async (u) => {
      const p = parsePreferences(u.preferences_json);
      const autonomyPolicy = getAutonomyPolicy(p);
      const credentials = await ensureApplyAccountCredentials(u).catch(
        () => null,
      );
      // CandidateFact/CandidateAnswer are the sole application truth. Explicit
      // local profile edits are converged first; CV/model extraction remains
      // unverified and therefore absent.
      await syncCandidateMemory(u as User);
      const [applyProfile, factSnapshot] = await Promise.all([
        verifiedApplicationProfile(u.id),
        verifiedCandidateSnapshot(u.id),
      ]);
      const verifiedEmail = applyProfile.email || null;
      const factHash = hashVerifiedCandidateSnapshot(factSnapshot);
      const policyHash = autonomyPolicyHash(autonomyPolicy);
      return [
        u.id,
        {
          contextId: p.browserbase_context_id || null,
          // `auto_submit` is a derived compatibility field. The capability
          // decision always comes from the current version-bound policy.
          autoSubmit: canSubmit(autonomyPolicy, p.auto_submit),
          browserHealth: p.browser_health,
          applyProfile,
          engineStats: p.apply_engine_stats,
          modelGatewayAuthorized: modelKeyOwners.has(u.id)
            && p.external_model_consent_version === 'openrouter-redacted-v1',
          autonomyPolicy,
          factHash,
          policyHash,
          consentVersion: p.external_model_consent_version || p.autonomy_policy_version || AUTONOMY_POLICY_VERSION,
          applyAccount: {
            name: applyProfile.name || null,
            email: verifiedEmail,
            phone: applyProfile.phone || null,
            password: credentials?.password ?? null,
            autoCreate: Boolean(
              credentials?.autoCreate &&
              credentials.email &&
              verifiedEmail &&
              credentials.email.toLowerCase() === verifiedEmail.toLowerCase()
            ),
          },
        },
      ] as const;
    }),
  );
  const prefsByUser = new Map(prefsEntries);
  const ownerById = new Map(owners.map((owner) => [owner.id, owner]));

  function issueInitialCapability(
    userId: string,
    task: typeof claimed[number],
    engine: 'stagehand' | 'skyvern',
    consentVersion: string,
  ): string | undefined {
    try {
      const cap = issueEngineCapability({
        userId,
        engine,
        releaseId: releaseId(),
        policyVersion: engine === 'stagehand' ? STAGEHAND_PILOT_VERSION : SKYVERN_PILOT_VERSION,
        consentVersion,
        taskId: task.id,
        attempt: task.attempt_count,
        cancelEpoch: task.cancel_epoch,
        workerId: workerId,
        expiresAt: new Date(Date.now() + INITIAL_CAPABILITY_LIFETIME_MS).toISOString(),
      });
      return encodeCapability(cap);
    } catch {
      return undefined;
    }
  }

  const cvUploadByJob = new Map(await Promise.all(jobs.map(async (job) => {
    const owner = ownerById.get(job.user_id);
    const factHash = prefsByUser.get(job.user_id)?.factHash;
    if (!owner || !factHash) return [job.id, null] as const;
    const upload = await resolveCurrentCvUpload(
      prisma,
      owner,
      job,
      factHash,
    );
    if (upload) {
      const task = claimedTaskByJob.get(job.id);
      let auditContentHash = upload.documentHash;
      let claimToFact: Prisma.InputJsonValue = [];
      let model: string | null = null;
      let promptVersion: string | null = null;
      if (upload.artifactId) {
        const artifact = await prisma.profileNode.findFirst({
          where: { id: upload.artifactId, user_id: owner.id },
          select: { value: true },
        });
        const wrapper = artifact?.value && typeof artifact.value === 'object' && !Array.isArray(artifact.value)
          ? artifact.value as Record<string, unknown>
          : null;
        const provenance = wrapper?.provenance && typeof wrapper.provenance === 'object' && !Array.isArray(wrapper.provenance)
          ? wrapper.provenance as Record<string, unknown>
          : null;
        if (typeof provenance?.documentHash === 'string') auditContentHash = provenance.documentHash;
        if (Array.isArray(provenance?.claimToFact)) claimToFact = provenance.claimToFact as Prisma.InputJsonValue;
        if (typeof provenance?.model === 'string') model = provenance.model;
        if (typeof provenance?.promptVersion === 'string') promptVersion = provenance.promptVersion;
      }
      const encryptedArchive = encryptSecret(JSON.stringify({
        version: 1,
        encoding: 'base64',
        bytes: upload.bytes.toString('base64'),
        filename: upload.filename,
        mime: upload.mime,
        documentHash: upload.documentHash,
        source: upload.source,
      }));
      await prisma.applicationArtifactAudit.upsert({
        where: {
          user_id_job_id_kind_content_hash: {
            user_id: owner.id,
            job_id: job.id,
            kind: upload.source,
            content_hash: auditContentHash,
          },
        },
        create: {
          user_id: owner.id,
          job_id: job.id,
          apply_task_id: task?.id ?? null,
          kind: upload.source,
          content_hash: auditContentHash,
          job_content_hash: groundedJobContentHash(job),
          model,
          prompt_version: promptVersion,
          claim_to_fact: claimToFact,
          encrypted_content: encryptedArchive,
        },
        update: {
          apply_task_id: task?.id ?? null,
          encrypted_content: encryptedArchive,
        },
      });
      if (task) {
        const latestCoverAudit = await prisma.applicationArtifactAudit.findFirst({
          where: { user_id: owner.id, job_id: job.id, kind: 'COVER_LETTER', apply_task_id: null },
          orderBy: { created_at: 'desc' },
          select: { id: true },
        });
        if (latestCoverAudit) {
          await prisma.applicationArtifactAudit.update({
            where: { id: latestCoverAudit.id },
            data: { apply_task_id: task.id },
          });
        }
      }
    }
    return [job.id, upload] as const;
  })));
  const portalCredentialsByJob = new Map(await Promise.all(jobs.map(async (job) => {
    const owner = ownerById.get(job.user_id);
    if (!owner) return [job.id, null] as const;
    const credentials = await ensurePortalAccountCredentials(owner, job.apply_target ?? job.url).catch(() => null);
    return [job.id, credentials] as const;
  })));

  const queue = claimed
    .map((task) => {
      const job = jobById.get(task.job_id);
      if (!job) return null;
      const prefs = prefsByUser.get(job.user_id);
      const owner = ownerById.get(job.user_id);
      const applicationDocument = applicationDocumentByJob.get(job.id);
      const cvUpload = cvUploadByJob.get(job.id);
      const documentHash = owner
        ? submissionDocumentHash({
            cvFile: owner.cv_file,
            cvText: owner.cv_text,
            cvUploadDocumentHash: cvUpload?.documentHash,
            coverLetter: applicationDocument?.cover_letter,
            coverLetterAuditJson: applicationDocument?.critique_json,
          })
        : undefined;
      const portalCredentials = portalCredentialsByJob.get(job.id);
      const portalCredentialMatchesVerifiedEmail = Boolean(
        portalCredentials?.email &&
        prefs?.applyAccount.email &&
        portalCredentials.email.toLowerCase() === prefs.applyAccount.email.toLowerCase(),
      );
      const prepareOnly = Boolean(prepareOnlyByApplyRun.get(task.apply_run_id)) || Boolean(task.prepare_only);
      const autoSubmit = !prepareOnly && (prefs?.autoSubmit ?? false);
      const readyToSubmit = !prepareOnly && (confirmed.has(job.id) || autoSubmit);
      // Inbox verification resume takes precedence over submit confirmations.
      // If the user confirmed submit after a pause, keep the resume marker so the
      // worker can skip re-mapping already-filled fields.
      const resumePhases = new Set(['INBOX_VERIFICATION_FOUND', 'MAINTENANCE_INBOX_VERIFICATION_FOUND']);
      const phase =
        task.phase && resumePhases.has(task.phase)
          ? task.phase
          : readyToSubmit && !autoSubmit
            ? 'WAITPOINT_CONFIRM_SUBMIT_RESOLVED'
            : task.phase;
      return {
        applyTaskId: task.id,
        workerId: task.worker_id,
        cancelEpoch: task.cancel_epoch,
        applyRunId: task.apply_run_id,
        autopilotRunId: autopilotRunByApplyRun.get(task.apply_run_id) ?? null,
        attemptCount: task.attempt_count,
        phase,
        verificationStartedAt:
          task.phase && resumePhases.has(task.phase)
            ? (submissionStartedAtByJob.get(job.id) ?? task.updated_at.toISOString())
            : task.updated_at.toISOString(),
        userId: job.user_id,
        jobKey: job.id,
        applyUrl: job.apply_target ?? job.url,
        allowedOrigins: [...new Set([job.url, job.apply_target].flatMap((value) => {
          if (!value) return [];
          try {
            const parsed = new URL(value);
            return parsed.protocol === 'https:' ? [parsed.origin] : [];
          } catch {
            return [];
          }
        }))],
        title: job.title,
        company: job.company,
        contextId: prefs?.contextId ?? null,
        prepareOnly,
        autoSubmit,
        readyToSubmit,
        browserHealth: prefs?.browserHealth ?? [],
        applyProfile: prefs?.applyProfile ?? {},
        transientAnswers: transientAnswersByJob.get(job.id) ?? {},
        modelGatewayAuthorized: prefs?.modelGatewayAuthorized ?? false,
        engineStats: prefs?.engineStats ?? {},
        skyvernLastRunAt: null,
        autonomyPolicy: prefs?.autonomyPolicy,
        factHash: prefs?.factHash,
        policyHash: prefs?.policyHash,
        documentHash,
        releaseId: releaseId(),
        consentVersion: prefs?.consentVersion ?? AUTONOMY_POLICY_VERSION,
        stagehandCapability: issueInitialCapability(job.user_id, task, 'stagehand', prefs?.consentVersion ?? AUTONOMY_POLICY_VERSION),
        skyvernCapability: issueInitialCapability(job.user_id, task, 'skyvern', prefs?.consentVersion ?? AUTONOMY_POLICY_VERSION),
        applyAccount: {
          ...(prefs?.applyAccount ?? { email: null, password: null, autoCreate: false }),
          email: prefs?.applyAccount.email ?? null,
          password: portalCredentialMatchesVerifiedEmail
            ? portalCredentials?.password ?? prefs?.applyAccount.password ?? null
            : null,
          autoCreate: portalCredentialMatchesVerifiedEmail
            ? portalCredentials?.autoCreate ?? prefs?.applyAccount.autoCreate ?? false
            : false,
        },
      };
    })
    .filter(Boolean);

  return NextResponse.json({ success: true, queue });
}
