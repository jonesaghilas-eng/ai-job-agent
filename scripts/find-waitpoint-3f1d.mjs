import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const wp = await runAsOperator(() => prisma.waitpoint.findFirst({
  where: { job_key: '3f1d5461-beb8-42ca-a070-b95252e50175', kind: 'CONFIRM_SUBMIT' },
  orderBy: { created_at: 'desc' }
}));
console.log(JSON.stringify(wp, null, 2));
