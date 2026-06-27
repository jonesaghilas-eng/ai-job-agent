import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Operational health: unresolved dead-letters + latest status per source. */
export async function GET() {
  try {
    await getCurrentUser(); // sets tenant context; ops health auto-scoped per user
    const [deadLetters, recent] = await Promise.all([
      prisma.deadLetter.findMany({
        where: { resolved_at: null },
        orderBy: { created_at: 'desc' },
        take: 50,
      }),
      prisma.sourceRun.findMany({ orderBy: { started_at: 'desc' }, take: 60 }),
    ]);

    // Latest status per source.
    const sources: Record<string, { status: string; fetched: number; at: Date }> = {};
    for (const r of recent) {
      if (!sources[r.source]) sources[r.source] = { status: r.status, fetched: r.fetched, at: r.started_at };
    }

    return NextResponse.json({
      success: true,
      dead_letter_count: deadLetters.length,
      dead_letters: deadLetters,
      sources,
    });
  } catch (error) {
    console.error('Ops read failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to read ops' }, { status: 500 });
  }
}
