import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { syncCandidateMemory, upsertCandidateAnswer } from '@/lib/profile-memory';
import { withUser } from '@/lib/with-tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const putSchema = z.object({
  question: z.string().trim().min(1).max(500),
  answer: z.unknown(),
  aliases: z.array(z.string().trim().min(1).max(500)).max(30).optional(),
  verified: z.boolean().optional(),
  sensitivity: z.enum(['NORMAL', 'SENSITIVE', 'HIGH']).optional(),
});

export async function GET() {
  return withUser(async (user) => {
    await syncCandidateMemory(user);
    const answers = await prisma.candidateAnswer.findMany({
      where: { user_id: user.id },
      orderBy: [{ use_count: 'desc' }, { canonical_question: 'asc' }],
    });
    return NextResponse.json({ success: true, answers }, { headers: { 'Cache-Control': 'no-store' } });
  });
}

export async function PUT(req: Request) {
  const parsed = putSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ success: false, error: 'Ogiltigt profilsvar', issues: parsed.error.flatten() }, { status: 400 });
  return withUser(async (user) => {
    const answer = await upsertCandidateAnswer({ userId: user.id, ...parsed.data, source: 'manual', verified: parsed.data.verified ?? true, confidence: 1 });
    return NextResponse.json({ success: true, answer });
  });
}
