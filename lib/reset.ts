import { prisma } from './db';

/**
 * Reset the workspace to a clean slate: delete all sourced jobs, applications,
 * runs and their derived rows — but KEEP the profile (User, ApiKey, ProfileNode)
 * and preferences. Used after onboarding so the board starts fresh from the new
 * strategy, and from a manual "start over" action.
 *
 * Deletion order respects foreign keys: AiLog (→AgentRun,Job) and Application
 * (→Job) before Job; Job (→AgentRun) before AgentRun. The *_key / run_id tables
 * have no FK constraints.
 */
export async function resetWorkspace(): Promise<void> {
  await prisma.$transaction([
    prisma.aiLog.deleteMany({}),
    prisma.application.deleteMany({}),
    prisma.job.deleteMany({}),
    prisma.agentRun.deleteMany({}),
    prisma.jobEvent.deleteMany({}),
    prisma.waitpoint.deleteMany({}),
    prisma.submissionIntent.deleteMany({}),
    prisma.runCost.deleteMany({}),
    prisma.deadLetter.deleteMany({}),
    prisma.sourceRun.deleteMany({}),
  ]);
}
