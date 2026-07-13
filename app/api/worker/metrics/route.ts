import { prisma } from '@/lib/db';
import { getWorkerMetrics, postWorkerMetrics } from '@/lib/worker-health';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  return getWorkerMetrics(req, prisma);
}

export async function POST(req: Request) {
  return postWorkerMetrics(req, prisma);
}
