import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const wp = await runAsOperator(() => prisma.waitpoint.findFirst({
  where: { job_key: 'fd6aed5c-9833-43c2-84b1-55e3442f0dc1', kind: 'CONFIRM_SUBMIT', status: 'OPEN' },
  orderBy: { created_at: 'desc' }
}));
console.log(JSON.stringify(wp, null, 2));
