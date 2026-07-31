import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const t = await runAsOperator(() => prisma.applyTask.findUnique({ where: { id: 'bffe4a98-bed0-4ac5-82f0-2a1484c09058' } }));
console.log(JSON.stringify(t, null, 2));
