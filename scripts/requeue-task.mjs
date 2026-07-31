import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const taskId = process.argv[2];
if (!taskId) throw new Error('Usage: npx tsx scripts/requeue-task.mjs <taskId>');
await runAsOperator(() => prisma.applyTask.updateMany({
  where: { id: taskId, status: 'BLOCKED_HUMAN' },
  data: {
    status: 'QUEUED',
    phase: 'CLAIMED',
    next_attempt_at: new Date(),
    lease_until: null,
    worker_id: null,
    last_error: null,
  },
}));
console.log(`requeued ${taskId}`);
