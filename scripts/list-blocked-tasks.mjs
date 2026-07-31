import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const tasks = await runAsOperator(() => prisma.applyTask.findMany({
  where: { status: 'BLOCKED_HUMAN', phase: 'CONFIRM_SUBMIT' },
  orderBy: { created_at: 'desc' },
  take: 10,
  include: { applyRun: true }
}));
for (const t of tasks) {
  const job = await runAsOperator(() => prisma.job.findUnique({ where: { id: t.job_id } }));
  console.log(JSON.stringify({ taskId: t.id, runId: t.apply_run_id, jobId: t.job_id, title: job?.title, company: job?.company, url: job?.url, status: t.applyRun?.status, created: t.created_at }, null, 2));
}
