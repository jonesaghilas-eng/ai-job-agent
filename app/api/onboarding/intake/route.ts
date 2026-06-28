import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { INTAKE_FIELDS, saveIntake, synthesizeStrategy } from '@/lib/onboarding';
import { resetWorkspace } from '@/lib/reset';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const VALID_IDS = new Set(INTAKE_FIELDS.map((f) => f.id));

const bodySchema = z.object({
  answers: z.record(z.string(), z.string()),
});

/**
 * Save the curated intake answers, then synthesize a grounded search +
 * positioning strategy from the CV + answers. Returns the strategy so the UI can
 * show the candidate exactly which roles the agent will search and how it will
 * position them.
 */
export async function POST(req: Request) {
  let parsed;
  try {
    parsed = bodySchema.parse(await req.json());
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid body' }, { status: 400 });
  }

  // Keep only known fields.
  const answers: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.answers)) {
    if (VALID_IDS.has(k)) answers[k] = v;
  }
  if (!answers.current_role?.trim() || !answers.desired_roles?.trim() || !answers.strengths?.trim()) {
    return NextResponse.json(
      { success: false, error: 'Fyll i minst nuvarande roll, önskat yrke och dina styrkor.' },
      { status: 400 },
    );
  }

  return withUser(async (user) => {
    await saveIntake(user, answers);

    // Fresh start: clear any previously sourced jobs/runs so the board reflects
    // only the new strategy. Profile + preferences are kept.
    await resetWorkspace().catch((e) => console.error('resetWorkspace failed:', e));

    try {
      // Re-read so synthesis sees the freshly saved preferences/nodes.
      const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      const strategy = await synthesizeStrategy(fresh);
      return NextResponse.json({ success: true, strategy });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Strategy synthesis failed';
      // Answers are saved; strategy is the only part that failed.
      return NextResponse.json({ success: true, strategy: null, warning: message });
    }
  });
}
