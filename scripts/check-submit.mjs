import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const taskId = process.argv[2];
if (!taskId) throw new Error('Usage: npx tsx scripts/check-submit.mjs <taskId>');
const task = await runAsOperator(() => prisma.applyTask.findUnique({ where: { id: taskId } }));
const job = task ? await runAsOperator(() => prisma.job.findUnique({ where: { id: task.job_id } })) : null;
console.log('Task:', JSON.stringify({ status: task?.status, phase: task?.phase, last_error: task?.last_error, jobId: task?.job_id, jobTitle: job?.title }, null, 2));
const intents = await runAsOperator(() => prisma.submissionIntent.findMany({ where: { job_key: task?.job_id }, orderBy: { created_at: 'desc' }, take: 3 }));
for (const i of intents) {
  console.log('Intent:', JSON.stringify({ id: i.id, status: i.status, mode: i.mode, external_ref: i.external_ref, last_error: i.last_error, created_at: i.created_at }, null, 2));
}
