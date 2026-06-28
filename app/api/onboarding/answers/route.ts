import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Autosave the raw onboarding answers (no strategy synthesis) so nothing the user
 * typed is ever lost — re-entering the wizard restores exactly what they left.
 */
export async function POST(req: Request) {
  let body: { answers?: Record<string, string> };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid body' }, { status: 400 });
  }
  const answers = body.answers && typeof body.answers === 'object' ? body.answers : null;
  if (!answers) return NextResponse.json({ success: false, error: 'Missing answers' }, { status: 400 });

  return withUser(async (user) => {
    const current = parsePreferences(user.preferences_json);
    // Merge so a partial save never wipes previously stored answers.
    const merged = { ...current.intake_answers, ...answers };
    const updated = sanitizePreferences({ intake_answers: merged }, current);
    await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(updated) } });
    return NextResponse.json({ success: true });
  });
}
