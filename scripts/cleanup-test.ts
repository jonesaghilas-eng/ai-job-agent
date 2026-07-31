import { requireLiveDatabaseTestOptIn } from './live-db-test-guard';
import os from 'node:os';

const DB_URL = process.env.DATABASE_URL ?? `file:${os.homedir()}/.nexus-data/nexus-v3.db`;
requireLiveDatabaseTestOptIn('cleanup-test', DB_URL);
process.env.DATABASE_URL = DB_URL;

let prisma: typeof import('../lib/db').prisma;
let runWithTenant: typeof import('../lib/tenant').runWithTenant;

async function loadCleanupDependencies() {
  ({ prisma } = await import('../lib/db'));
  ({ runWithTenant } = await import('../lib/tenant'));
}

async function main() {
  await loadCleanupDependencies();
  const user = await prisma.user.findUnique({ where: { email: 'test@example.com' } });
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
