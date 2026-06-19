import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { scrapePlatsbankenJobs } from '@/lib/scraper';
import {
  scoreJob,
  buildStrategy,
  generateCoverLetter,
  critiqueCoverLetter,
  resolveLlmForUser,
  CRITIQUE_REVISE_THRESHOLD,
} from '@/lib/ai-tasks';
import { transitionJobState, handleJobError } from '@/lib/state-machine';
import { getCurrentUser } from '@/lib/auth';

export const maxDuration = 60; // Allow Vercel to run up to 60s

const MAX_FETCH = 10;
const MAX_SCORE = 10;
const MAX_GENERATE = 3;
const MIN_SCORE_CAP = 0.50;

export async function POST() {
  const startTime = Date.now();
  
  try {
    // 1. Single Active Run Lock
    const twoMinutesAgo = new Date(Date.now() - 120000);
    const activeRun = await prisma.agentRun.findFirst({
      where: { 
        status: "RUNNING",
        started_at: { gte: twoMinutesAgo } // Only consider it active if it started < 2 mins ago
      }
    });

    if (activeRun) {
      return NextResponse.json({ 
        success: false, 
        error: "A workflow is already currently running. Aborting to prevent cron overlap." 
      }, { status: 409 });
    }

    // 2. Resume or Start Run
    let run = await prisma.agentRun.findFirst({
      where: { status: "PARTIAL" },
      orderBy: { started_at: 'desc' }
    });

    if (!run) {
      run = await prisma.agentRun.create({ data: { status: "RUNNING", cursor_state: JSON.stringify({ phase: "FETCH" }) } });
    } else {
      await prisma.agentRun.update({ where: { id: run.id }, data: { status: "RUNNING", started_at: new Date() } }); // Update started_at to lock it
    }

    const canProceed = () => {
      // Time Budget: 80% of 60s = 48s
      return (Date.now() - startTime) < (run!.time_budget_ms * 0.8);
    };

    const user = await getCurrentUser();

    const preferences = user.preferences_json ? JSON.parse(user.preferences_json) : {};
    const query = preferences.query || "utvecklare";
    // Respect the user's configured minimum match score (Profile page), with a
    // hard floor so we never draft for clearly-irrelevant jobs.
    const minScore = typeof preferences.min_score === 'number'
      ? Math.max(preferences.min_score, MIN_SCORE_CAP)
      : 0.75;

    // Resolve the user's LLM config (decrypted BYOK + chosen models). If absent,
    // we still fetch jobs but skip the AI phases rather than crashing.
    const llm = await resolveLlmForUser(user);

    let fetchedCount = run.jobs_fetched;
    let scoredCount = run.jobs_scored;
    let generatedCount = run.jobs_ranked;

    const updateCursor = async (phase: string) => {
      await prisma.agentRun.update({
        where: { id: run!.id },
        data: { cursor_state: JSON.stringify({ phase }) }
      });
    };

    // ==========================================
    // PHASE 1: FETCH
    // ==========================================
    if (canProceed()) {
      await updateCursor("FETCH");
      const rawJobs = await scrapePlatsbankenJobs(query, MAX_FETCH);
      
      for (const jobData of rawJobs) {
        if (!canProceed()) break;
        const job = await prisma.job.upsert({
          where: { url: jobData.url },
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
        if (job.run_id === run.id) fetchedCount++;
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
    if (llm && canProceed()) {
      await updateCursor("SCORE");
      const jobsToScore = await prisma.job.findMany({
        where: { status: "FETCHED" },
        take: MAX_SCORE
      });

      for (const job of jobsToScore) {
        if (!canProceed()) break;
        try {
          await transitionJobState(job.id, "FETCHED", "SCORING");
          const { score } = await scoreJob(llm.score, job.id, job.description, user.cv_text, run.id);
          
          await prisma.job.update({
            where: { id: job.id },
            data: { score, status: "SCORED" }
          });
          scoredCount++;
        } catch (err) {
          await handleJobError(job.id, "SCORING", err instanceof Error ? err.message : String(err));
        }
      }
    }

    // ==========================================
    // PHASE 3: DB-DRIVEN RANKING & BACKFILL
    // ==========================================
    if (canProceed()) {
      await updateCursor("RANK");
      
      // Pull SCORED and SCORED_OLD
      const rankedJobs = await prisma.job.findMany({
        where: { 
          status: { in: ["SCORED", "SCORED_OLD"] },
          score: { gte: minScore }
        },
        orderBy: { score: 'desc' },
        take: MAX_GENERATE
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
    if (llm && canProceed()) {
      await updateCursor("GENERATE");
      const jobsToDraft = await prisma.job.findMany({
        where: { status: "RANKED" },
        take: MAX_GENERATE
      });

      for (const job of jobsToDraft) {
        if (!canProceed()) break;
        try {
          await transitionJobState(job.id, "RANKED", "DRAFTING");

          // 1. Strategy: what the employer wants + the candidate's angle.
          const strategy = await buildStrategy(llm.cover, job.id, job, user.cv_text, run.id);
          await prisma.job.update({
            where: { id: job.id },
            data: { strategy_json: JSON.stringify(strategy) }
          });

          // 2. Draft the letter executing that strategy.
          let coverLetter = await generateCoverLetter(llm.cover, job.id, job, user.cv_text, strategy, run.id);

          // 3. Self-critique; adopt the revised letter if the draft is weak.
          const critique = await critiqueCoverLetter(llm.cover, job.id, job, coverLetter, strategy, run.id);
          if (critique.score < CRITIQUE_REVISE_THRESHOLD && critique.revised_letter) {
            coverLetter = critique.revised_letter;
          }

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
        } catch (err) {
          await handleJobError(job.id, "DRAFTING", err instanceof Error ? err.message : String(err));
        }
      }
    }

    // Determine if we finished the entire workflow or if we had to pause due to time budget
    const finalStatus = canProceed() ? "COMPLETED" : "PARTIAL";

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
      elapsed_ms: Date.now() - startTime,
      stats: { fetched: fetchedCount, scored: scoredCount, generated: generatedCount }
    });

  } catch (error) {
    console.error("Agent Run Error:", error);
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
