import { prisma } from '../lib/db';
import { runAsOperator } from '../lib/tenant';
const files = await runAsOperator(() => prisma.candidateFile.findMany({
  where: { user_id: 'cf99c52c-dc84-465f-ad06-c757896fd919' },
  orderBy: { created_at: 'desc' },
  select: { id: true, filename: true, file_type: true, mimetype: true, created_at: true, source: true }
}));
console.log(JSON.stringify(files, null, 2));
