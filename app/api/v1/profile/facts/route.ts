import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { syncCandidateMemory, upsertCandidateFact } from '@/lib/profile-memory';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const putSchema = z.object({
  key: z.string().trim().min(1).max(120),
  value: z.unknown(),
  aliases: z.array(z.string().trim().min(1).max(160)).max(30).optional(),
  verified: z.boolean().optional(),
  sensitivity: z.enum(['NORMAL', 'SENSITIVE', 'HIGH']).optional(),
});

export async function GET() {
  return withUser(async (user) => {
    await syncCandidateMemory(user);
    const facts = await prisma.candidateFact.findMany({
      where: { user_id: user.id },
      orderBy: [{ sensitivity: 'asc' }, { key: 'asc' }],
    });
    return NextResponse.json({ success: true, facts }, { headers: { 'Cache-Control': 'no-store' } });
  });
}

export async function PUT(req: Request) {
  const parsed = putSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ success: false, error: 'Ogiltig profilfakta', issues: parsed.error.flatten() }, { status: 400 });
  return withUser(async (user) => {
    const fact = await upsertCandidateFact({ userId: user.id, ...parsed.data, source: 'manual', verified: parsed.data.verified ?? true, confidence: 1 });
    return NextResponse.json({ success: true, fact });
  });
}
