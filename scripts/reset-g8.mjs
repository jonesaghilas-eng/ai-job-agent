import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const JOB_ID = process.argv[2] || 'be78771e-afb0-4ad0-89da-8717606ac25e';
const user = await runAsOperator(() => prisma.user.findUnique({ where: { email: 'jones.aghilas@gmail.com' }, select: { id: true } }));
if (!user) throw new Error('Real user not found');
await runAsOperator(() => prisma.$transaction(async (tx) => {
  // Delete the uncertain submission intent and its evidence so G8 can claim fresh.
  const intent = await tx.submissionIntent.findUnique({ where: { idempotency_key: `submit:${JOB_ID}` } });
  if (intent) {
    await tx.submissionEvidence.deleteMany({ where: { intent_id: intent.id } });
    await tx.submitQuotaReservation.deleteMany({ where: { intent_id: intent.id } });
    await tx.sideEffectGrant.deleteMany({ where: { intent_id: intent.id } });
    await tx.submissionIntent.delete({ where: { id: intent.id } });
  }
  // Reset the job and its terminal task so createApplyRun will pick it up.
  await tx.job.updateMany({
    where: { id: JOB_ID, user_id: user.id },
    data: { status: 'APPROVED', last_error: null },
  });
  await tx.applyTask.updateMany({
    where: { job_id: JOB_ID, user_id: user.id },
    data: { status: 'QUEUED', phase: 'CLAIMED', last_error: null, lease_until: null, worker_id: null, next_attempt_at: new Date() },
  });
}));
console.log(`Reset G8 state for job ${JOB_ID}`);
