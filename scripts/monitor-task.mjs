import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const taskId = process.argv[2];
const poll = async () => {
  while (true) {
    const task = await runAsOperator(() => prisma.applyTask.findUnique({ where: { id: taskId }, select: { status: true, phase: true, last_error: true, attempt_count: true } }));
    console.log(JSON.stringify(task));
    const terminal = new Set(['SUBMITTED_VERIFIED', 'SUBMIT_UNVERIFIED', 'FAILED', 'CLOSED', 'BLOCKED_HUMAN']);
    if (terminal.has(task?.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
};
poll();
