import { NextResponse } from 'next/server';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { drainNotificationOutbox } from '@/lib/notify';
import { setOperator } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();
  let body: { limit?: number } = {};
  try { body = await req.json(); } catch { body = {}; }
  const result = await drainNotificationOutbox(body.limit);
  return NextResponse.json({ success: true, ...result });
}
