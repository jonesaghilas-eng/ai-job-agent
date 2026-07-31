import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const EMAIL = process.argv[2] || 'test@example.com';
const user = await runAsOperator(() => prisma.user.findUnique({ where: { email: EMAIL }, select: { id: true } }));
if (!user) throw new Error(`User ${EMAIL} not found`);
const { count: sg } = await runAsOperator(() => prisma.$executeRaw`
  DELETE FROM "SideEffectGrant" WHERE "user_id" = ${user.id}
`);
const { count: sq } = await runAsOperator(() => prisma.$executeRaw`
  DELETE FROM "SubmitQuotaReservation" WHERE "user_id" = ${user.id}
`);
console.log(`Deleted ${sg} SideEffectGrant and ${sq} SubmitQuotaReservation rows for ${EMAIL}`);
