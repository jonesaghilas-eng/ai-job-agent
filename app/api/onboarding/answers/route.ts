import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentUser } from '@/lib/auth';
import { createNode, ProfileKind } from '@/lib/profile';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VALID_KINDS = new Set<string>(Object.values(ProfileKind));

const bodySchema = z.object({
  answers: z
    .array(
      z.object({
        question: z.string().min(1),
        answer: z.string().min(1),
        category: z.string().optional(),
      }),
    )
    .min(1),
});

/** Persist intake answers as grounded profile nodes (the anti-hallucination store). */
export async function POST(req: Request) {
  let parsed;
  try {
    parsed = bodySchema.parse(await req.json());
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid body' }, { status: 400 });
  }

  const user = await getCurrentUser();
  const answers = parsed.answers.filter((a) => a.answer.trim().length > 0);

  let saved = 0;
  for (const a of answers) {
    const kind = (a.category && VALID_KINDS.has(a.category) ? a.category : ProfileKind.ANSWER) as ProfileKind;
    await createNode({
      userId: user.id,
      kind,
      key: a.question.slice(0, 200),
      text: a.answer.trim(),
      source: 'onboarding',
    });
    saved += 1;
    
    // If this is the "Desired Job" question, extract search queries
    if (a.question === 'Vilket yrke skulle du vilja jobba med?') {
      const { extractSearchStrategy } = await import('@/lib/onboarding');
      await extractSearchStrategy(user, a.answer.trim()).catch(e => console.error('Strategy extraction failed:', e));
    }
  }

  return NextResponse.json({ success: true, saved });
}
