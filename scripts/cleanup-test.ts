import { assertDisposableTestDatabase, assertExampleUser } from '../lib/scenario-runner-safety';

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) {
  throw new Error('cleanup-test requires an explicit DATABASE_URL; it must never default to ~/.nexus-data');
}
assertDisposableTestDatabase('cleanup-test', DB_URL);
assertExampleUser(process.env.NEXUS_LOCAL_USER_EMAIL ?? 'test@example.com', 'cleanup-test');
process.env.DATABASE_URL = DB_URL;

async function main() {
  const { prisma } = await import('../lib/db');
  const { runWithTenant } = await import('../lib/tenant');
  const email = process.env.NEXUS_LOCAL_USER_EMAIL ?? 'test@example.com';
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) { console.log('no user'); return; }
  await runWithTenant(user.id, async () => {
    const jobs = await prisma.job.findMany({ where: { url: { contains: 'localhost:3999' } } });
    console.log('jobs', jobs.map(j => j.id));
    for (const job of jobs) {
      await prisma.applyTask.deleteMany({ where: { job_id: job.id } });
      await prisma.application.deleteMany({ where: { job_id: job.id } });
      await prisma.waitpoint.deleteMany({ where: { job_key: job.id } });
      await prisma.job.delete({ where: { id: job.id } });
    }
    await prisma.applyRun.deleteMany({ where: { user_id: user.id } });
    await prisma.jobEvent.deleteMany({ where: { job_key: { in: jobs.map(j => j.id) } } });
    console.log('deleted', jobs.length);
  });
}
main().catch(e => { console.error(e); process.exit(1); });
