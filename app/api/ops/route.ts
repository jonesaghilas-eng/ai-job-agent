import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Operational health: unresolved dead-letters + latest status per source. */
export async function GET() {
  try {
    return await withUser(async () => {
    const [deadLetterCount, deadLetters, recent] = await Promise.all([
      prisma.deadLetter.count({ where: { resolved_at: null } }),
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
      dead_letter_count: deadLetterCount,
      dead_letters: deadLetters.map((letter) => {
        const payload = letter.payload && typeof letter.payload === 'object' && !Array.isArray(letter.payload)
          ? { ...(letter.payload as Record<string, unknown>) }
          : letter.payload;
        if (payload && typeof payload === 'object' && 'screenshot' in payload) {
          delete payload.screenshot;
          payload.screenshotAvailable = true;
        }
        return { ...letter, payload };
      }),
      sources,
    });
    });
  } catch (error) {
    console.error('Ops read failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to read ops' }, { status: 500 });
  }
}
