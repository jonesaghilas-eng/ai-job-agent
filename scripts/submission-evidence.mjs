import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const intentId = process.argv[2];
const evidence = await runAsOperator(() => prisma.submissionEvidence.findMany({
  where: { intent_id: intentId },
  orderBy: { created_at: 'desc' },
  take: 10,
  select: { id: true, evidence_type: true, strength: true, source: true, reference: true, raw_snapshot: true, created_at: true },
}));
console.log(JSON.stringify(evidence, null, 2));
