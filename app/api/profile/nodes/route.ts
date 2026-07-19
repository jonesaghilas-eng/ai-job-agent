import { NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { runWithTenant } from '@/lib/tenant';
import {
  getProfileNodes, selectRelevant, seedNodesFromCvText, createNode, deleteNode, ProfileKind,
} from '@/lib/profile';
import { logger } from '@/lib/logger';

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
    return runWithTenant(user.id, async () => {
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
    });
  } catch (error) {
    logger.error('Profile nodes failed:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ success: false, error: 'Failed to load profile graph' }, { status: 500 });
  }
}

/** Create a profile node. */
export async function POST(req: Request) {
  let body: { kind?: string; text?: string; key?: string; value?: Record<string, unknown> };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.kind || !VALID_KINDS.has(body.kind)) {
    return NextResponse.json({ success: false, error: 'Require a valid kind' }, { status: 400 });
  }
  if (!body.text?.trim() && (!body.value || typeof body.value !== 'object')) {
    return NextResponse.json({ success: false, error: 'Require text or value' }, { status: 400 });
  }
  const user = await getCurrentUser();
  return runWithTenant(user.id, async () => {
    const node = await createNode({
      userId: user.id,
      kind: body.kind as ProfileKind,
      text: body.text?.trim(),
      key: body.key?.trim() || undefined,
      value: body.value,
    });
    return NextResponse.json({ success: true, node });
  });
}

/** Delete a profile node by id (?id=). */
export async function DELETE(req: Request) {
  const id = new URL(req.url).searchParams.get('id');
  if (!id) return NextResponse.json({ success: false, error: 'Missing id' }, { status: 400 });
  const user = await getCurrentUser();
  return runWithTenant(user.id, async () => {
    const ok = await deleteNode(user.id, id);
    if (!ok) return NextResponse.json({ success: false, error: 'Not found' }, { status: 404 });
    return NextResponse.json({ success: true });
  });
}
