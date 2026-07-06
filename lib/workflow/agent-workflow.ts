import { createWorkflow } from '@tanstack/workflow-core';
import { z } from 'zod';
import { prisma } from '../db';
import { getCurrentUser } from '../auth';
import { fetchAllSources } from '../sources';
import {
  resolveLlmForUser, scoreJob, buildStrategy, generateCoverLetter, critiqueCoverLetter,
  CRITIQUE_REVISE_THRESHOLD,
} from '../ai-tasks';
import { parsePreferences, searchQueries, preferenceSummary } from '../preferences';
import { profileHighlights } from '../profile';
import { buildOutcomeSummary } from '../learning';
import { budgetOk } from '../budget';
import { createApplyRun } from '../apply/run';

/**
 * The agent run as a durable workflow — at feature parity with /api/run-agent
 * (advanced preferences, profile-graph context, outcome learning signal, budget
 * kill-switch, multi-query sourcing). Each phase is a `ctx.step`, so a crash
 * resumes from the last completed phase. This is the scheduled durable path
 * (swept by /api/workflow/sweep); /api/run-agent stays as the manual fallback.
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
  const prefs = parsePreferences(user.preferences_json);
  const queries = searchQueries(prefs);
  const prefSummary = preferenceSummary(prefs);
  const minScore = Math.max(prefs.min_score, 0.5);
  const hasCv = Boolean(user.cv_text && user.cv_text.trim());
  const llm = hasCv ? await ctx.step('resolve-llm', () => resolveLlmForUser(user)) : null;
  const learning = await ctx.step('learning', () => buildOutcomeSummary());

  await ctx.step('open-run', () =>
    prisma.agentRun.upsert({
      where: { id: runId },
      update: { status: 'RUNNING' },
      create: { id: runId, status: 'RUNNING' },
    }),
  );

  // 1. Source jobs across every configured role search, deduped by URL.
  const sourced = await ctx.step('fetch', async () => {
    const seen = new Set<string>();
    const raw: Awaited<ReturnType<typeof fetchAllSources>> = [];
    for (const q of queries) {
      if (raw.length >= ctx.input.maxFetch) break;
      const batch = await fetchAllSources(q, ctx.input.maxFetch);
      for (const j of batch) {
        if (raw.length >= ctx.input.maxFetch) break;
        if (seen.has(j.url)) continue;
        seen.add(j.url);
        raw.push(j);
      }
    }
    let n = 0;
    for (const j of raw) {
      const job = await prisma.job.upsert({
        where: { user_id_url: { user_id: user.id, url: j.url } },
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
    // 2. Score fetched jobs — preference + relevant-experience + learning context.
    scored = await ctx.step('score', async () => {
      const jobs = await prisma.job.findMany({ where: { status: 'FETCHED' }, take: 10 });
      let n = 0;
      for (const job of jobs) {
        if (!(await budgetOk(runId))) break;
        try {
          const highlights = await profileHighlights(user.id, `${job.title} ${job.description}`);
          const context = [prefSummary, highlights, learning].filter(Boolean).join('\n\n');
          const { score } = await scoreJob(llm.score, job.id, job.description, user.cv_text, runId, context);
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
      const ranked = await prisma.job.findMany({
        where: { status: { in: ['SCORED', 'RANKED'] }, score: { gte: minScore } },
        orderBy: { score: 'desc' },
        take: ctx.input.maxDraft,
      });
      let n = 0;
      const draftedFormJobIds: string[] = [];
      for (const job of ranked) {
        if (!(await budgetOk(runId))) break;
        try {
          await prisma.job.update({ where: { id: job.id }, data: { status: 'RANKED' } });
          const highlights = await profileHighlights(user.id, `${job.title} ${job.description}`);
          const context = [prefSummary, highlights, learning].filter(Boolean).join('\n\n');
          const letterCtx = [prefSummary, highlights].filter(Boolean).join('\n\n');

          const strategy = await buildStrategy(llm.cover, job.id, job, user.cv_text, runId, context);
          await prisma.job.update({ where: { id: job.id }, data: { strategy_json: JSON.stringify(strategy) } });
          let letter = await generateCoverLetter(llm.cover, job.id, job, user.cv_text, strategy, runId, letterCtx);
          const critique = await critiqueCoverLetter(llm.cover, job.id, job, letter, strategy, runId);
          if (critique.score < CRITIQUE_REVISE_THRESHOLD && critique.revised_letter) {
            letter = critique.revised_letter;
          }
          const existing = await prisma.application.findFirst({ where: { job_id: job.id } });
          if (!existing) {
            await prisma.application.create({
              data: { job_id: job.id, cover_letter: letter, critique_json: JSON.stringify(critique), status: 'DRAFTED' },
            });
          }
          await prisma.job.update({ where: { id: job.id }, data: { status: 'DRAFTED' } });
          if (['FORM', 'EXTERNAL'].includes(job.apply_method ?? '') && (job.apply_target || job.url)) {
            draftedFormJobIds.push(job.id);
          }
          n++;
        } catch {
          /* per-job failure is non-fatal */
        }
      }
      // Seamless mode: with auto_submit on, hand the new drafts straight to the
      // browser worker — no manual DRAFTED→APPROVED click (same as run-agent).
      if (prefs.auto_submit && draftedFormJobIds.length > 0) {
        await createApplyRun({ user, jobIds: draftedFormJobIds, mode: 'FULL_AUTOPILOT', speedProfile: 'AGGRESSIVE_HUMAN' }).catch(() => {});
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
