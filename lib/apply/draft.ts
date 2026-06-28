import type { User } from '@prisma/client';
import { prisma } from '../db';
import {
  resolveLlmForUser,
  buildStrategy,
  generateCoverLetter,
  critiqueCoverLetter,
  CRITIQUE_REVISE_THRESHOLD,
} from '../ai-tasks';
import { parsePreferences, preferenceSummary } from '../preferences';
import { profileHighlights } from '../profile';

/**
 * Draft a tailored cover letter for ONE job, on demand — so a job is never a
 * dead-end ("no draft, nothing to do"). Mirrors the run's GENERATE phase but for
 * a single job: grounded strategy → letter → self-critique, persisted as a
 * DRAFTED Application. Strictly grounded in the user's real CV + profile.
 *
 * Must run inside a tenant context (withUser). Throws with a clear message when
 * prerequisites are missing so the route can surface it.
 */
export async function draftForJob(user: User, jobId: string, letterModel?: string): Promise<{ letter: string }> {
  if (!user.cv_text || !user.cv_text.trim()) {
    throw new Error('Add your CV first so the draft can be grounded in your real experience.');
  }
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('No active API key — add one in Settings or onboarding first.');

  const job = await prisma.job.findUnique({ where: { id: jobId } });
  if (!job) throw new Error('Job not found');

  const prefs = parsePreferences(user.preferences_json);
  const highlights = await profileHighlights(user.id, `${job.title} ${job.description}`);
  const ctx = [preferenceSummary(prefs), highlights].filter(Boolean).join('\n\n');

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

  const strategy = await buildStrategy(llm.cover, job.id, job, user.cv_text, runId, ctx);
  const letterCfg = letterModel ? { ...llm.cover, model: letterModel } : llm.cover;
  let letter = await generateCoverLetter(letterCfg, job.id, job, user.cv_text, strategy, runId, ctx);

  const critique = await critiqueCoverLetter(llm.cover, job.id, job, letter, strategy, runId);
  if (critique.score < CRITIQUE_REVISE_THRESHOLD && critique.revised_letter) {
    letter = critique.revised_letter;
  }

  // Persist: strategy on the job + a fresh DRAFTED application. Don't downgrade a
  // job that's already APPLIED/REJECTED.
  await prisma.job.update({ where: { id: job.id }, data: { strategy_json: JSON.stringify(strategy) } });
  await prisma.application.create({
    data: { job_id: job.id, cover_letter: letter, critique_json: JSON.stringify(critique), status: 'DRAFTED' },
  });
  await prisma.job.updateMany({
    where: { id: job.id, status: { notIn: ['APPLIED', 'REJECTED'] } },
    data: { status: 'DRAFTED' },
  });

  return { letter };
}
