import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { parsePreferences, searchQueries } from '@/lib/preferences';
import { listEnabledSources } from '@/lib/sources';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The session "plan": what the agent will do if you press Start right now —
 * which roles it searches, where, and whether it's ready (CV + key + a target).
 */
export async function GET() {
  const user = await getCurrentUser();
  const prefs = parsePreferences(user.preferences_json);
  const queries = prefs.queries.length ? searchQueries(prefs) : [];

  const key = await prisma.apiKey.findFirst({ where: { user_id: user.id, is_active: true } });

  return NextResponse.json({
    queries,
    sources: listEnabledSources(),
    hasCv: Boolean(user.cv_text && user.cv_text.trim()),
    hasKey: Boolean(key),
    minScore: prefs.min_score,
    strategy: prefs.strategy || '',
  });
}
