import type { User } from '@prisma/client';
import { prisma } from '../db';
import {
  resolveLlmForUser,
  buildStrategy,
} from '../ai-tasks';
import { externalModelCandidateSnapshot, syncCandidateMemory } from '../profile-memory';
import { generateGroundedCoverLetter } from '../grounded-documents';

/**
 * Draft a tailored cover letter for ONE job, on demand — so a job is never a
 * dead-end ("no draft, nothing to do"). Mirrors the run's GENERATE phase but for
 * a single job: grounded strategy → letter, persisted as a DRAFTED
 * Application. Strictly grounded in verified candidate facts, with the
 * original CV retained only as an immutable local audit source.
 *
 * Must run inside a tenant context (withUser). Throws with a clear message when
 * prerequisites are missing so the route can surface it.
 */
export async function draftForJob(user: User, jobId: string, letterModel?: string): Promise<{ letter: string }> {
  if (!user.cv_file && !user.cv_text.trim()) {
    throw new Error('Add your CV first so the draft can be grounded in your real experience.');
  }
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('No active API key — add one in Settings or onboarding first.');

  const job = await prisma.job.findUnique({ where: { id: jobId } });
  if (!job) throw new Error('Job not found');

  await syncCandidateMemory(user);
  const verifiedFacts = await externalModelCandidateSnapshot(user.id);
  if (verifiedFacts.length === 0) {
    throw new Error('Confirm verified profile facts before generating a cover letter.');
  }
  const groundedFacts = verifiedFacts
    .map((fact) => `[FACT ${fact.sourceId}] ${fact.canonicalKey}: ${fact.value}`)
    .join('\n');

  // Ad-hoc drafts (manual apply) still call the LLM, and every AI call is logged
  // to AiLog whose run_id is a REQUIRED FK to AgentRun. A literal 'adhoc-draft'
  // id has no matching run, so the log write hit AiLog_run_id_fkey and silently
  // killed the draft. Reuse ONE sentinel "manual applications" run per user so
  // those logs have a real parent. status COMPLETED keeps it out of the runs list
  // as active and clear of the single-RUNNING per-user lock.
  const adhocRun = await prisma.agentRun.upsert({
    where: { id: `adhoc-${user.id}` },
    create: {
      id: `adhoc-${user.id}`,
      user_id: user.id,
      status: 'COMPLETED',
      instructions: 'Manuella ansökningar (utkast på begäran)',
      ended_at: new Date(),
    },
    update: {},
  });
  const runId = adhocRun.id;

  const strategy = await buildStrategy(llm.cover, job.id, job, groundedFacts, runId);
  // v1 has one version-bound text model and no automatic/interactive expensive
  // fallback lane. Keep the legacy argument inert for API compatibility.
  void letterModel;
  const letterCfg = llm.cover;
  const groundedLetter = await generateGroundedCoverLetter({
    user,
    job,
    cfg: letterCfg,
    strategy,
    runId,
  });
  const letter = groundedLetter.text;

  const critiqueWithProvenance = {
    score: 1,
    issues: [],
    revised_letter: null,
    groundingStatus: 'VERIFIED_FACT_MAPPING_COMPLETE',
    provenance: groundedLetter.provenance,
  };

  // Persist: strategy on the job + a fresh DRAFTED application. Don't downgrade a
  // job that's already APPLIED/REJECTED.
  await prisma.job.update({ where: { id: job.id }, data: { strategy_json: JSON.stringify(strategy) } });
  await prisma.application.create({
    data: {
      user_id: user.id,
      job_id: job.id,
      cover_letter: letter,
      critique_json: JSON.stringify(critiqueWithProvenance),
      status: 'DRAFTED',
    },
  });
  await prisma.job.updateMany({
    where: { id: job.id, status: { notIn: ['APPLIED', 'REJECTED'] } },
    data: { status: 'DRAFTED' },
  });

  return { letter };
}
