import { createWorkflow } from '@tanstack/workflow-core';
import { z } from 'zod';
import { prisma } from '../db';
import { getCurrentUser } from '../auth';
import { fetchAllSources } from '../sources';
import {
  resolveLlmForUser, scoreJob, buildStrategy, generateCoverLetter, critiqueCoverLetter,
  CRITIQUE_REVISE_THRESHOLD,
} from '../ai-tasks';

/**
 * The agent run as a durable workflow. Each phase is a `ctx.step`, so a crash
 * resumes from the last completed phase (durable execution) instead of redoing
 * everything. The workflow records itself as an AgentRun (keyed by ctx.runId) so
 * it appears in the Runs view and satisfies the AiLog → AgentRun foreign key.
 *
 * The legacy /api/run-agent route stays as the manual trigger; this workflow is
 * the scheduled, durable path (swept by /api/workflow/sweep).
 */
export const agentWorkflow = createWorkflow({
  id: 'agent-sweep',
  input: z.object({
    maxFetch: z.number().default(10),
    maxDraft: z.number().default(3),
  }),
}).handler(async (ctx) => {
  const runId = ctx.runId;

  const user = await ctx.step('resolve-user', () => getCurrentUser());
  let prefs: { query?: string; min_score?: number } = {};
  try {
    prefs = user.preferences_json ? JSON.parse(user.preferences_json) : {};
  } catch {
    prefs = {};
  }
  const query: string = prefs.query || 'utvecklare';
  const minScore: number =
    typeof prefs.min_score === 'number' ? Math.max(prefs.min_score, 0.5) : 0.75;
  const hasCv = Boolean(user.cv_text && user.cv_text.trim());
  const llm = hasCv ? await ctx.step('resolve-llm', () => resolveLlmForUser(user)) : null;

  await ctx.step('open-run', () =>
    prisma.agentRun.upsert({
      where: { id: runId },
      update: { status: 'RUNNING' },
      create: { id: runId, status: 'RUNNING' },
    }),
  );

  // 1. Source jobs from all enabled sources.
  const sourced = await ctx.step('fetch', async () => {
    const raw = await fetchAllSources(query, ctx.input.maxFetch);
    let n = 0;
    for (const j of raw) {
      const job = await prisma.job.upsert({
        where: { url: j.url },
        update: {},
        create: {
          title: j.title, company: j.company, description: j.description, url: j.url,
          location: j.location, apply_method: j.applyMethod, apply_target: j.applyTarget,
          status: 'FETCHED',
        },
      });
      if (job.status === 'FETCHED') n++;
    }
    return n;
  });

  let scored = 0;
  let drafted = 0;

  if (llm) {
    // 2. Score fetched jobs.
    scored = await ctx.step('score', async () => {
      const jobs = await prisma.job.findMany({ where: { status: 'FETCHED' }, take: 10 });
      let n = 0;
      for (const job of jobs) {
        try {
          const { score } = await scoreJob(llm.score, job.id, job.description, user.cv_text, runId);
          await prisma.job.update({ where: { id: job.id }, data: { score, status: 'SCORED' } });
          n++;
        } catch {
          /* per-job failure is non-fatal */
        }
      }
      return n;
    });

    // 3. Strategy → draft → critique for the top-ranked jobs.
    drafted = await ctx.step('draft', async () => {
      // Include RANKED so a job left mid-draft by a crash is re-picked on resume.
      const ranked = await prisma.job.findMany({
        where: { status: { in: ['SCORED', 'RANKED'] }, score: { gte: minScore } },
        orderBy: { score: 'desc' },
        take: ctx.input.maxDraft,
      });
      let n = 0;
      for (const job of ranked) {
        try {
          await prisma.job.update({ where: { id: job.id }, data: { status: 'RANKED' } });
          const strategy = await buildStrategy(llm.cover, job.id, job, user.cv_text, runId);
          await prisma.job.update({ where: { id: job.id }, data: { strategy_json: JSON.stringify(strategy) } });
          let letter = await generateCoverLetter(llm.cover, job.id, job, user.cv_text, strategy, runId);
          const critique = await critiqueCoverLetter(llm.cover, job.id, job, letter, strategy, runId);
          if (critique.score < CRITIQUE_REVISE_THRESHOLD && critique.revised_letter) {
            letter = critique.revised_letter;
          }
          // Don't create a duplicate application if a prior (crashed) attempt did.
          const existing = await prisma.application.findFirst({ where: { job_id: job.id } });
          if (!existing) {
            await prisma.application.create({
              data: { job_id: job.id, cover_letter: letter, critique_json: JSON.stringify(critique), status: 'DRAFTED' },
            });
          }
          await prisma.job.update({ where: { id: job.id }, data: { status: 'DRAFTED' } });
          n++;
        } catch {
          /* per-job failure is non-fatal */
        }
      }
      return n;
    });
  }

  await ctx.step('close-run', () =>
    prisma.agentRun.update({
      where: { id: runId },
      data: {
        status: 'COMPLETED', ended_at: new Date(),
        jobs_fetched: sourced, jobs_scored: scored, jobs_ranked: drafted,
      },
    }),
  );

  return { sourced, scored, drafted };
});
