import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const t = await runAsOperator(() => prisma.applyTask.findUnique({ where: { id: '096088e6-7c87-4a84-b0f1-6835a105b5cd' } }));
console.log(JSON.stringify(t, null, 2));
