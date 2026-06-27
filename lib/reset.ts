import { prisma } from './db';

/**
 * Reset the working board to a clean slate: delete sourced jobs, applications and
 * their derived rows — but KEEP the profile (User, ApiKey, ProfileNode) and
 * preferences, AND preserve the session archive (AgentRun + RunCost) so every run
 * stays logged and auditable across a "start over". Used after onboarding so the
 * board reflects the new strategy, and from the manual "start over" action.
 *
 * Deletion order respects foreign keys: AiLog (→AgentRun,Job) and Application
 * (→Job) before Job. AgentRun is preserved (its now-empty job/log relations are
 * fine); RunCost has no FK and is kept as the cost record.
 */
export async function resetWorkspace(): Promise<void> {
  await prisma.$transaction([
    prisma.aiLog.deleteMany({}),
    prisma.application.deleteMany({}),
    prisma.job.deleteMany({}),
    prisma.jobEvent.deleteMany({}),
    prisma.waitpoint.deleteMany({}),
    prisma.submissionIntent.deleteMany({}),
    prisma.deadLetter.deleteMany({}),
    prisma.sourceRun.deleteMany({}),
  ]);
  // Close out any non-terminal runs so the next start creates a fresh archive
  // entry rather than resuming an emptied PARTIAL run.
  await prisma.agentRun.updateMany({
    where: { status: { in: ['RUNNING', 'PARTIAL'] } },
    data: { status: 'COMPLETED', ended_at: new Date() },
  });
}
