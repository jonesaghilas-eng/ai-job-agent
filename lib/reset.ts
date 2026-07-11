import { prisma } from './db';

/**
 * End the active search session without deleting the pipeline. Jobs,
 * applications, events, reports and waitpoints are durable user history and a
 * strategy/session action must never erase them.
 */
export async function resetWorkspace(): Promise<void> {
  await prisma.agentRun.updateMany({
    where: { status: { in: ['RUNNING', 'PARTIAL'] } },
    data: { status: 'COMPLETED', ended_at: new Date() },
  });
}
