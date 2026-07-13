import { prisma } from '@/lib/db';
import { getWorkerHealth } from '@/lib/worker-health';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  return getWorkerHealth(req, prisma);
}
