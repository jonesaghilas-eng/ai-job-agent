import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { getProfileNodes, selectRelevant, seedNodesFromCvText, ProfileKind } from '@/lib/profile';

const VALID_KINDS = new Set<string>(Object.values(ProfileKind));

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The personal profile graph for the current user.
 *
 * - First call auto-migrates the legacy single `cv_text` into `experience` nodes.
 * - `?jobText=...` returns nodes ranked by relevance to that job (contextual
 *   weighting); otherwise returns the full graph.
 * - `?kind=experience|fact|preference|constraint|answer` filters by kind.
 */
export async function GET(req: Request) {
  try {
    const user = await getCurrentUser();
    await seedNodesFromCvText(user.id, user.cv_text);

    const url = new URL(req.url);
    const jobText = url.searchParams.get('jobText');
    const kindParam = url.searchParams.get('kind');
    if (kindParam && !VALID_KINDS.has(kindParam)) {
      return NextResponse.json({ success: false, error: 'Invalid kind' }, { status: 400 });
    }
    const kind = (kindParam as ProfileKind | null) ?? undefined;

    if (jobText) {
      const ranked = await selectRelevant({ userId: user.id, jobText, kind, limit: 10 });
      return NextResponse.json({ success: true, ranked });
    }

    const nodes = await getProfileNodes(user.id, kind);
    return NextResponse.json({ success: true, nodes });
  } catch (error) {
    console.error('Profile nodes failed:', error);
    return NextResponse.json({ success: false, error: 'Failed to load profile graph' }, { status: 500 });
  }
}
