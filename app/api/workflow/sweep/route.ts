import { createVercelWorkflowSweepHandler } from '@tanstack/workflow-vercel';
import { workflowRuntime } from '@/lib/workflow/runtime.server';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * Durable-workflow sweep: materializes schedules, starts due runs, and resumes
 * paused/timer runs. Wire to Vercel Cron in vercel.json; protected by CRON_SECRET.
 */
export const GET = createVercelWorkflowSweepHandler({
  runtime: workflowRuntime,
  cronSecret: process.env.CRON_SECRET,
  maxDurationMs: 55_000,
});
