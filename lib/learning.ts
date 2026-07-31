import { prisma } from './db';
import { JobEventType } from './events';

/**
 * The feedback half of the loop: turn recorded outcomes (interview / rejection)
 * into a compact signal the agent can learn from. Injected into scoring and
 * strategy so the agent leans toward the kinds of roles that converted and away
 * from those that didn't — making the loop self-improving over time, per user.
 */
export async function buildOutcomeSummary(userId: string, limit = 40): Promise<string> {
  const events = await prisma.jobEvent.findMany({
    where: { user_id: userId, type: JobEventType.OUTCOME_RECORDED },
    orderBy: { occurred_at: 'desc' },
    take: limit,
    select: { job_key: true, payload: true },
  });
  if (events.length === 0) return '';

  const jobKeys = [...new Set(events.map((e) => e.job_key))];
  const jobs = await prisma.job.findMany({
    where: { user_id: userId, id: { in: jobKeys } },
    select: { id: true, title: true, company: true },
  });
  const jobMap = new Map(jobs.map((j) => [j.id, j]));

  const interviews: string[] = [];
  const rejections: string[] = [];
  for (const e of events) {
    const outcome = (e.payload as { outcome?: string } | null)?.outcome;
    const j = jobMap.get(e.job_key);
    const label = j ? `${j.title} @ ${j.company}` : e.job_key;
    if (outcome === 'interview') interviews.push(label);
    else if (outcome === 'rejection') rejections.push(label);
  }
  if (interviews.length === 0 && rejections.length === 0) return '';

  const lines = [
    "PAST OUTCOMES (learn from these — favor roles like the interviews, be warier of ones like the rejections):",
  ];
  if (interviews.length) lines.push(`Led to interviews: ${interviews.slice(0, 15).join('; ')}`);
  if (rejections.length) lines.push(`Led to rejections: ${rejections.slice(0, 15).join('; ')}`);
  return lines.join('\n');
}
