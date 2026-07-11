import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { fetchAllSources } from '@/lib/sources';
import {
  scoreJob,
  buildStrategy,
  generateCoverLetter,
  critiqueCoverLetter,
  resolveLlmForUser,
  reasonerModelFor,
  deepRerank,
  CRITIQUE_REVISE_THRESHOLD,
} from '@/lib/ai-tasks';
import { transitionJobState, handleJobError } from '@/lib/state-machine';
import { createApplyRun } from '@/lib/apply/run';
import { recordEvent, JobEventType } from '@/lib/events';
import { autoApplyEmail } from '@/lib/apply/auto';
import { getCurrentUser } from '@/lib/auth';
import { runWithTenant } from '@/lib/tenant';
import { budgetOk } from '@/lib/budget';
import { parsePreferences, searchQueries, preferenceSummary } from '@/lib/preferences';
import { buildSearchQueries, sourceLevelFilter } from '@/lib/search-strategy';
import { bootstrapPreferencesIfNeeded } from '@/lib/preferences-bootstrap';
import { profileHighlights } from '@/lib/profile';
import { buildOutcomeSummary } from '@/lib/learning';

export const maxDuration = 60; // Allow Vercel to run up to 60s

const MAX_FETCH = 10; // default per-session fetch cap when none is supplied
const MIN_SCORE_CAP = 0.50;

// Common Swedish-city spelling variants so location matching is robust.
const CITY_ALIASES: Record<string, string[]> = {
  'göteborg': ['göteborg', 'goteborg', 'gothenburg'],
  'malmö': ['malmö', 'malmo', 'malmoe'],
  'stockholm': ['stockholm'],
};

/**
 * Honor the user's location preference at the SOURCE so we never surface jobs in
 * cities they didn't ask for (e.g. Uddevalla when they chose Göteborg/Stockholm).
 * Keeps: remote roles (when remote is acceptable) and jobs with no stated location
 * (ambiguous — don't over-filter). Drops jobs whose KNOWN location matches none of
 * the preferred cities.
 */
function locationAllowed(
  locations: string[],
  remote: string,
  loc: string | null,
  text: string,
): boolean {
  if (!locations.length) return true; // no constraint set
  const hay = `${loc ?? ''} ${text}`.toLowerCase();
  if (['any', 'remote', 'hybrid'].includes(remote) && /\b(distans|remote|hybrid|på distans)\b/.test(hay)) {
    return true;
  }
  if (!loc || !loc.trim()) return true; // unknown location — keep (ambiguous)
  const l = loc.toLowerCase();
  return locations.some((pl) => {
    const base = pl.toLowerCase().trim();
    if (!base) return false;
    return (CITY_ALIASES[base] ?? [base]).some((a) => l.includes(a));
  });
}

export async function POST(req: Request) {
  const startTime = Date.now();

  // Optional per-session controls: how many jobs to pull this run and an
  // optional query override. Body is optional (cron/top-bar send none).
  let body: {
    limit?: number;
    queries?: string[];
    letterModel?: string;
    instructions?: string;
    quality?: boolean;
    offset?: number;
    timeBudgetMs?: number;
    runId?: string;
  } = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const fetchCap = Math.min(30, Math.max(1, Number(body.limit) || MAX_FETCH));
  const requestedBudgetMs = Math.min(55_000, Math.max(10_000, Number(body.timeBudgetMs) || 50_000));
  // Page offset so repeated cycles in a timed run fetch NEW postings, not the same.
  const offset = Math.max(0, Math.min(2000, Number(body.offset) || 0));
  const genCap = Math.min(8, Math.max(1, Math.round(fetchCap / 5)));
  // Deliberate quality mode: raise the match bar and draft fewer-but-better.
  const quality = body.quality === true;
  const effGenCap = quality ? Math.min(genCap, 3) : genCap;
  // In quality mode, shortlist MORE candidates so R1 can deep-rank down to the best.
  const rankCap = quality ? Math.min(8, genCap * 2) : effGenCap;
  // Optional per-session model for the cover letter only (e.g. deepseek-reasoner
  // for deeper letters). Scoring/strategy/critique stay on the JSON-safe model.
  const letterModel =
    typeof body.letterModel === 'string' && body.letterModel.trim() ? body.letterModel.trim() : null;
  // Optional per-session free-text steer. Capped, archived on the run, and
  // injected (high priority) into scoring + letter context for this run only.
  const instructions =
    typeof body.instructions === 'string' && body.instructions.trim()
      ? body.instructions.trim().slice(0, 2000)
      : null;
  const overrideQueries = Array.isArray(body.queries)
    ? body.queries.filter((q): q is string => typeof q === 'string' && q.trim() !== '').map((q) => q.trim())
    : [];

  // Resolve the user OUTSIDE the tenant scope (User isn't tenant-scoped), then run
  // the entire agent inside a real ALS tenant context (storage.run). enterWith
  // alone does not reliably survive the await back into this handler, which left
  // tenant queries running with no context (intermittent 500s); runWithTenant is
  // reliable and also prevents context bleed across reused serverless instances.
  let user: Awaited<ReturnType<typeof getCurrentUser>>;
  try {
    user = await getCurrentUser();
  } catch {
    return NextResponse.json({ success: false, error: 'UNAUTHENTICATED' }, { status: 401 });
  }

  return runWithTenant(user.id, async () => {
    let run: Awaited<ReturnType<typeof prisma.agentRun.findFirst>> = null;
    try {
    // Self-heal: expire this user's RUNNING runs that crashed (started > budget
    // + grace ago) so the per-user lock never wedges permanently.
    const staleMs = Math.max(120_000, requestedBudgetMs + 60_000);
    const twoMinutesAgo = new Date(Date.now() - staleMs);
    await prisma.agentRun.updateMany({
      where: { status: "RUNNING", started_at: { lt: twoMinutesAgo } },
      data: { status: "FAILED", ended_at: new Date() },
    });

    // Acquire the single active run atomically. A partial unique index on
    // status = 'RUNNING' guarantees exclusivity; a concurrent acquirer hits
    // P2002 and is told a run is already in progress (no TOCTOU race).
    try {
      const partial = body.runId
        ? await prisma.agentRun.findFirst({ where: { id: body.runId, status: "PARTIAL" } })
        : null;
      if (partial) {
        run = await prisma.agentRun.update({
          where: { id: partial.id },
          data: { status: "RUNNING", started_at: new Date(), time_budget_ms: requestedBudgetMs },
        });
      } else {
        run = await prisma.agentRun.create({
          data: {
            status: "RUNNING",
            cursor_state: JSON.stringify({ phase: "FETCH", note: "Starting the session work loop" }),
            time_budget_ms: requestedBudgetMs,
          },
        });
      }
    } catch (lockErr) {
      if (
        lockErr && typeof lockErr === 'object' && 'code' in lockErr &&
        (lockErr as { code?: string }).code === 'P2002'
      ) {
        return NextResponse.json(
          { success: false, error: "A workflow is already running. Aborting to prevent overlap." },
          { status: 409 },
        );
      }
      throw lockErr;
    }

    if (!run) {
      return NextResponse.json({ success: false, error: "Failed to acquire run" }, { status: 500 });
    }

    const canProceed = () => {
      // Keep a small response margin so the caller always gets audited state.
      return (Date.now() - startTime) < Math.max(1_000, run!.time_budget_ms - 2_500);
    };
    const initialFetched = run.jobs_fetched;
    const initialScored = run.jobs_scored;
    const initialGenerated = run.jobs_ranked;

    // Per-user advanced preferences drive sourcing (which role searches to run),
    // scoring (wants/dealbreakers) and tailoring (tone/guidance). If the user
    // has a CV but empty preferences, bootstrap a minimal set from the CV so
    // the agent runs out of the box.
    const bootstrap = await bootstrapPreferencesIfNeeded(user);
    if (bootstrap.bootstrapped) user = bootstrap.user;
    const prefs = parsePreferences(user.preferences_json);
    // Synonym-expanded strategy queries (Swedish/English variants, skill→role,
    // location combos); plain stored queries only as fallback.
    const strategyQueries = buildSearchQueries(prefs);
    const queries = overrideQueries.length ? overrideQueries : strategyQueries.length ? strategyQueries : searchQueries(prefs);
    const prefSummary = preferenceSummary(prefs);
    // The user's optional steer for this run, threaded into scoring + letters.
    const sessionSteer = instructions
      ? `SESSION INSTRUCTIONS (apply with high priority for THIS run; never invent facts not in the CV/profile): ${instructions}`
      : '';

    // Archive the per-session controls on the run so it's fully auditable later.
    await prisma.agentRun.update({
      where: { id: run.id },
      data: {
        instructions: instructions ?? undefined,
        letter_model: letterModel ?? undefined,
        params_json: JSON.stringify({
          limit: fetchCap,
          queries,
          offset,
          quality,
          protocol: [
            'source new jobs',
            'score fetched backlog with the fast structured model',
            'rank and optionally R1-rerank the shortlist',
            'write strategy + letter + critique for selected jobs',
            'queue approved form jobs for the browser worker',
          ],
        }),
      },
    });
    // Feedback half of the loop: past interview/rejection outcomes as a signal
    // the scorer/strategist learns from (computed once per run).
    const learning = await buildOutcomeSummary();
    // Respect the user's configured minimum match score, with a hard floor so we
    // never draft for clearly-irrelevant jobs.
    const minScore = Math.max(prefs.min_score, quality ? 0.8 : MIN_SCORE_CAP);

    // Resolve the user's LLM config (decrypted BYOK + chosen models). If absent,
    // we still fetch jobs but skip the AI phases rather than crashing.
    const llm = await resolveLlmForUser(user);
    // Quality mode: a deep-reasoning (R1) config for the final shortlist re-rank,
    // if the user's provider has a reasoner. Null otherwise → keep the V3 order.
    const reasonerModel = quality && llm ? reasonerModelFor(llm.score.provider) : null;
    const reasonerCfg = reasonerModel && llm ? { ...llm.cover, model: reasonerModel } : null;
    // The AI phases need a CV to score/tailor against — skip them if it's empty.
    const hasCv = Boolean(user.cv_text && user.cv_text.trim());

    let fetchedCount = run.jobs_fetched;
    let scoredCount = run.jobs_scored;
    let generatedCount = run.jobs_ranked;
    let foundCount = 0; // raw results returned by sources this cycle (before DB dedupe)
    // Budget kill-switch: set when the run/day cost cap is hit mid-run so we end
    // gracefully as PARTIAL instead of silently spending past the ceiling.
    let haltedForBudget = false;

    // Persist phase + current counts so the UI can show live progress while the
    // run is still executing (polled via /api/runs/active).
    const persist = async (phase: string, note?: string) => {
      await prisma.agentRun.update({
        where: { id: run!.id },
        data: {
          cursor_state: JSON.stringify({ phase, note, elapsed_ms: Date.now() - startTime }),
          jobs_fetched: fetchedCount,
          jobs_scored: scoredCount,
          jobs_ranked: generatedCount,
        },
      });
    };
    const updateCursor = persist;

    // ==========================================
    // PHASE 1: FETCH
    // ==========================================
    if (canProceed()) {
      await updateCursor("FETCH", "Searching sources and paging past jobs already on the board");
      // Source across every role search and PAGE FORWARD past jobs already in the
      // board, so each run surfaces genuinely NEW postings (Platsbanken has
      // thousands). Bounded per cycle by pages + the time budget.
      const rawJobs: Awaited<ReturnType<typeof fetchAllSources>> = [];
      const seenUrls = new Set<string>();
      const PAGE = fetchCap;
      const MAX_PAGES = 8; // how deep to page per query in one cycle
      for (const q of queries) {
        if (rawJobs.length >= fetchCap) break;
        let pageOffset = offset;
        for (let p = 0; p < MAX_PAGES && rawJobs.length < fetchCap && canProceed(); p++) {
          const batch = await fetchAllSources(q, PAGE, pageOffset);
          foundCount += batch.length;
          if (batch.length === 0) break; // source exhausted for this query
          // Keep right-city, not-yet-seen-this-cycle candidates that pass the
          // cheap dealbreaker filter (excluded keywords/companies) — certainties
          // are dropped here so they never cost AI scoring.
          const passesDealbreakers = sourceLevelFilter(prefs);
          const candidates = batch.filter(
            (jd) => !seenUrls.has(jd.url) && passesDealbreakers(jd) && locationAllowed(prefs.locations, prefs.remote, jd.location, jd.description),
          );
          // …and skip the ones already saved to the board so we add NEW jobs.
          const urls = candidates.map((c) => c.url);
          const existing = urls.length
            ? new Set(
                (await prisma.job.findMany({ where: { url: { in: urls } }, select: { url: true } })).map((j) => j.url),
              )
            : new Set<string>();
          for (const jd of candidates) {
            if (rawJobs.length >= fetchCap) break;
            if (existing.has(jd.url)) continue;
            seenUrls.add(jd.url);
            rawJobs.push(jd);
          }
          pageOffset += PAGE;
          if (pageOffset > 1900) break; // JobTech offset ceiling
        }
      }

      for (const jobData of rawJobs) {
        if (!canProceed()) break;
        const job = await prisma.job.upsert({
          // Jobs are unique per user (url can recur across users).
          where: { user_id_url: { user_id: user.id, url: jobData.url } },
          update: {},
          create: {
            run_id: run.id,
            title: jobData.title,
            company: jobData.company,
            description: jobData.description,
            url: jobData.url,
            location: jobData.location,
            apply_method: jobData.applyMethod,
            apply_target: jobData.applyTarget,
            status: "FETCHED",
          }
        });
        if (job.run_id === run.id) {
          fetchedCount++;
          await recordEvent({
            jobKey: job.id,
            type: JobEventType.OBSERVED,
            payload: {
              title: jobData.title,
              company: jobData.company,
              location: jobData.location,
              applyMethod: jobData.applyMethod,
              applyTarget: jobData.applyTarget,
              runId: run.id,
            },
            source: 'agent',
          });
        }
      }
    }

    // Recover Retries
    if (canProceed()) {
      await prisma.job.updateMany({
        where: { 
          status: "RETRY_PENDING", 
          next_retry_at: { lte: new Date() } 
        },
        data: { status: "FETCHED" } // Push back into the pipeline
      });
    }

    // ==========================================
    // PHASE 2: SCORE (Batch Limited)
    // ==========================================
    if (llm && hasCv && canProceed()) {
      await updateCursor("SCORE");
      const jobsToScore = await prisma.job.findMany({
        where: { status: "FETCHED" },
        take: fetchCap
      });

      for (const job of jobsToScore) {
        if (!canProceed()) break;
        if (!(await budgetOk(run.id))) { haltedForBudget = true; break; }
        try {
          await transitionJobState(job.id, "FETCHED", "SCORING");
          // Per-job: most relevant profile nodes + preferences + learning signal.
          const highlights = await profileHighlights(user.id, `${job.title} ${job.description}`);
          const ctx = [prefSummary, sessionSteer, highlights, learning].filter(Boolean).join('\n\n');
          const { score } = await scoreJob(llm.score, job.id, job.description, user.cv_text, run.id, ctx);
          
          await prisma.job.update({
            where: { id: job.id },
            data: { score, status: "SCORED" }
          });
          scoredCount++;
          await recordEvent({ jobKey: job.id, type: JobEventType.SCORED, payload: { score }, source: 'agent' });
          await persist("SCORE", `Scored ${scoredCount - initialScored} job(s) in this slice`);
        } catch (err) {
          await handleJobError(job.id, "SCORING", err instanceof Error ? err.message : String(err));
        }
      }
    }

    // ==========================================
    // PHASE 3: DB-DRIVEN RANKING & BACKFILL
    // ==========================================
    if (canProceed()) {
      await updateCursor("RANK", reasonerCfg ? "Ranking with score threshold, then R1 rerank for the shortlist" : "Ranking by match score and constraints");
      
      // Pull SCORED and SCORED_OLD
      const rankedJobs = await prisma.job.findMany({
        where: {
          status: { in: ["SCORED", "SCORED_OLD"] },
          score: { gte: minScore }
        },
        orderBy: { score: 'desc' },
        take: rankCap
      });

      const rankedJobIds = rankedJobs.map(j => j.id);

      if (rankedJobIds.length > 0) {
        // We do conditional update for SCORED -> RANKED
        await prisma.job.updateMany({
          where: { id: { in: rankedJobIds }, status: "SCORED" },
          data: { status: "RANKED" }
        });
        // And SCORED_OLD -> RANKED
        await prisma.job.updateMany({
          where: { id: { in: rankedJobIds }, status: "SCORED_OLD" },
          data: { status: "RANKED" }
        });
        await Promise.all(
          rankedJobs.map((job, index) =>
            recordEvent({
              jobKey: job.id,
              type: JobEventType.RANKED,
              payload: { rank: index + 1, score: job.score, minScore, quality },
              source: reasonerCfg ? 'agent:r1-rerank' : 'agent',
            }),
          ),
        );
      }

      // Safe Replay: Move remaining SCORED to SCORED_OLD (CANDIDATE_BACKLOG)
      await prisma.job.updateMany({
        where: { status: "SCORED" },
        data: { status: "SCORED_OLD" }
      });
    }

    // ==========================================
    // PHASE 4: STRATEGY → DRAFT → CRITIQUE
    // ==========================================
    if (llm && hasCv && canProceed()) {
      await updateCursor("GENERATE", "Writing strategy, cover letter, and critique for the best matches");
      let jobsToDraft = await prisma.job.findMany({
        where: { status: "RANKED" },
        take: rankCap
      });

      // Quality mode: let R1 deep-rank the shortlist and draft only its top picks.
      if (reasonerCfg && jobsToDraft.length > 1) {
        try {
          const order = await deepRerank(reasonerCfg, jobsToDraft, user.cv_text, run.id, prefSummary);
          const byId = new Map(jobsToDraft.map((j) => [j.id, j]));
          jobsToDraft = order.map((id) => byId.get(id)).filter((j): j is typeof jobsToDraft[number] => Boolean(j)).slice(0, effGenCap);
        } catch (e) {
          console.error('deepRerank failed, keeping score order:', e instanceof Error ? e.message : e);
          jobsToDraft = jobsToDraft.slice(0, effGenCap);
        }
      } else {
        jobsToDraft = jobsToDraft.slice(0, effGenCap);
      }

      const draftedFormJobIds: string[] = [];
      for (const job of jobsToDraft) {
        if (!canProceed()) break;
        if (!(await budgetOk(run.id))) { haltedForBudget = true; break; }
        try {
          await transitionJobState(job.id, "RANKED", "DRAFTING");

          // Per-job context: relevant profile nodes + preferences (+ learning).
          const highlights = await profileHighlights(user.id, `${job.title} ${job.description}`);
          const ctx = [prefSummary, sessionSteer, highlights, learning].filter(Boolean).join('\n\n');
          const letterCtx = [prefSummary, sessionSteer, highlights].filter(Boolean).join('\n\n');

          // 1. Strategy: what the employer wants + the candidate's angle.
          const strategy = await buildStrategy(llm.cover, job.id, job, user.cv_text, run.id, ctx);
          await prisma.job.update({
            where: { id: job.id },
            data: { strategy_json: JSON.stringify(strategy) }
          });
          await recordEvent({
            jobKey: job.id,
            type: JobEventType.STRATEGY_SET,
            payload: { angle: strategy.candidate_angle, tone: strategy.tone },
            source: 'agent',
          });

          // 2. Draft the letter executing that strategy (optional stronger model).
          const letterCfg = letterModel ? { ...llm.cover, model: letterModel } : llm.cover;
          let coverLetter = await generateCoverLetter(letterCfg, job.id, job, user.cv_text, strategy, run.id, letterCtx);

          // 3. Self-critique; adopt the revised letter if the draft is weak.
          const critique = await critiqueCoverLetter(llm.cover, job.id, job, coverLetter, strategy, run.id);
          if (critique.score < CRITIQUE_REVISE_THRESHOLD && critique.revised_letter) {
            coverLetter = critique.revised_letter;
          }
          await recordEvent({
            jobKey: job.id,
            type: JobEventType.CRITIQUED,
            payload: { score: critique.score, revised: Boolean(critique.revised_letter) },
            source: 'agent',
          });

          await prisma.application.create({
            data: {
              job_id: job.id,
              cover_letter: coverLetter,
              critique_json: JSON.stringify(critique),
              status: "DRAFTED",
            }
          });

          await prisma.job.update({
            where: { id: job.id },
            data: { status: "DRAFTED" }
          });
          generatedCount++;
          if (['FORM', 'EXTERNAL'].includes(job.apply_method ?? '') && (job.apply_target || job.url)) {
            draftedFormJobIds.push(job.id);
          }
          await recordEvent({ jobKey: job.id, type: JobEventType.DRAFTED, source: 'agent' });
          await persist("GENERATE", `Drafted ${generatedCount - initialGenerated} application(s) in this slice`);

          // Auto-apply: in auto mode, send email applications immediately (drafts
          // for FORM/EXTERNAL still wait for the worker/human). Best-effort — a
          // failure leaves the job DRAFTED for one-tap manual send.
          if (prefs.auto_apply) {
            try {
              await autoApplyEmail(user, job.id);
            } catch (sendErr) {
              console.error('auto-apply failed for', job.id, sendErr);
            }
          }
        } catch (err) {
          await handleJobError(job.id, "DRAFTING", err instanceof Error ? err.message : String(err));
        }
      }

      // Seamless mode: with auto_submit on, hand newly drafted FORM/EXTERNAL jobs
      // straight to the browser worker — the DRAFTED→APPROVED click was the last
      // manual step in the pipeline. Best-effort: a failure leaves them DRAFTED
      // for one-tap manual enqueue from Applications.
      if (prefs.auto_submit && draftedFormJobIds.length > 0) {
        try {
          await createApplyRun({ user, jobIds: draftedFormJobIds, mode: 'FULL_AUTOPILOT', speedProfile: 'AGGRESSIVE_HUMAN' });
        } catch (enqueueErr) {
          console.error('auto_submit enqueue failed:', enqueueErr instanceof Error ? enqueueErr.message : enqueueErr);
        }
      }
    }

    // Finished the whole workflow, or paused (time budget exhausted or the cost
    // kill-switch tripped). Either pause resumes on the next run.
    const finalStatus = (canProceed() && !haltedForBudget) ? "COMPLETED" : "PARTIAL";

    await prisma.agentRun.update({
      where: { id: run.id },
      data: {
        status: finalStatus,
        ended_at: finalStatus === "COMPLETED" ? new Date() : null,
        jobs_fetched: fetchedCount,
        jobs_scored: scoredCount,
        jobs_ranked: generatedCount
      }
    });

    return NextResponse.json({
      success: true,
      run_id: run.id,
      status: finalStatus,
      llm_configured: Boolean(llm),
      halted: haltedForBudget ? 'budget' : undefined,
      elapsed_ms: Date.now() - startTime,
        stats: {
          fetched: fetchedCount - initialFetched,
          scored: scoredCount - initialScored,
          generated: generatedCount - initialGenerated,
          found: foundCount,
        },
        totals: { fetched: fetchedCount, scored: scoredCount, generated: generatedCount },
    });

    } catch (error) {
      console.error("Agent Run Error:", error);
      // Release the lock: never leave the run stuck in RUNNING.
      if (run) {
        await prisma.agentRun
          .update({ where: { id: run.id }, data: { status: "FAILED", ended_at: new Date() } })
          .catch(() => {});
      }
      const message = error instanceof Error ? error.message : String(error);
      return NextResponse.json({ success: false, error: message }, { status: 500 });
    }
  });
}
