import { NextResponse } from 'next/server';
import { z } from 'zod';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { candidateTextValue, rejectCandidateFact, upsertCandidateFact } from '@/lib/profile-memory';

const updateSchema = z.object({
  facts: z.array(z.object({
    key: z.string().min(1).max(120),
    value: z.string().max(4000),
    decision: z.enum(['CONFIRM', 'REJECT']),
  })).max(100),
});

export async function GET() {
  return withUser(async (user) => {
    const facts = await prisma.candidateFact.findMany({
      where: { user_id: user.id },
      orderBy: [{ verified: 'desc' }, { sensitivity: 'asc' }, { key: 'asc' }],
    });
    return NextResponse.json({
      facts: facts.map((fact) => ({
        key: fact.key,
        value: candidateTextValue(fact.value) ?? '',
        source: fact.source,
        verified: fact.verified,
        confidence: fact.confidence,
        sensitivity: fact.sensitivity,
      })),
    });
  });
}

export async function PUT(request: Request) {
  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'INVALID_FACT_REVIEW', details: parsed.error.issues }, { status: 400 });
  return withUser(async (user) => {
    for (const fact of parsed.data.facts) {
      if (fact.decision === 'REJECT') {
        await rejectCandidateFact(user.id, fact.key);
        continue;
      }
      if (!fact.value.trim()) return NextResponse.json({ error: `EMPTY_CONFIRMED_FACT:${fact.key}` }, { status: 400 });
      await upsertCandidateFact({
        userId: user.id,
        key: fact.key,
        value: fact.value.trim(),
        source: 'profile_manual',
        verified: true,
        confidence: 1,
      });
    }
    return NextResponse.json({ success: true });
  });
}
