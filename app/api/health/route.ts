import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Health check — verifies the app can reach the database. Hit this right after
 * setting DATABASE_URL to confirm production is wired correctly:
 *   200 { ok: true,  db: "connected" }     → ready to test
 *   503 { ok: false, db: "unreachable" }   → DATABASE_URL is wrong/unreachable
 */
export async function GET() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return NextResponse.json({ ok: true, db: 'connected' });
  } catch (error) {
    console.error('Health check failed:', error);
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return NextResponse.json({ ok: false, db: 'unreachable', reason }, { status: 503 });
  }
}
