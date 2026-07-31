import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const t = await runAsOperator(() => prisma.applyTask.findFirst({
  where: { status: 'BLOCKED_HUMAN', phase: 'CONFIRM_SUBMIT' },
  orderBy: { created_at: 'desc' },
  include: { applyRun: true }
}));
if (!t) { console.log('none'); process.exit(0); }
const job = await runAsOperator(() => prisma.job.findUnique({ where: { id: t.job_id } }));
console.log(JSON.stringify({ task: t, job }, null, 2));
