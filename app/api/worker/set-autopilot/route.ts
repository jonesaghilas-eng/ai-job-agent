import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { AUTONOMY_POLICY_VERSION } from '@/lib/autonomy/policy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Operator toggle for the autonomy flags (auto_apply = email sends, auto_submit
 * = browser submits + auto-enqueue of new drafts). Worker-secret only — lets the
 * operator enable seamless mode on the user's explicit request without a UI
 * session, and the Telegram agent can be wired to it later.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  const body = await req.json().catch(() => ({})) as { autoApply?: boolean; autoSubmit?: boolean };
  if (typeof body.autoApply !== 'boolean' && typeof body.autoSubmit !== 'boolean') {
    return NextResponse.json({ success: false, error: 'Nothing to set' }, { status: 400 });
  }

  const result = await runAsOperator(async () => {
    const users = await prisma.user.findMany({ select: { id: true, preferences_json: true } });
    const applied: Array<{ id: string; auto_apply: boolean; auto_submit: boolean }> = [];
    for (const u of users) {
      const current = parsePreferences(u.preferences_json);
      const patch: Record<string, boolean | string> = {};
      if (typeof body.autoApply === 'boolean') {
        patch.auto_apply = body.autoApply;
      }
      if (typeof body.autoSubmit === 'boolean') {
        patch.auto_submit = body.autoSubmit;
        patch.submit_consent_version = body.autoSubmit ? AUTONOMY_POLICY_VERSION : '';
        patch.autonomy_mode = body.autoSubmit ? 'AUTONOMOUS' : 'REVIEW_EACH';
        patch.autonomy_enabled = true;
      }
      if (typeof body.autoApply === 'boolean' || typeof body.autoSubmit === 'boolean') {
        patch.autonomy_policy_version = AUTONOMY_POLICY_VERSION;
      }
      const updated = sanitizePreferences(patch, current);
      await prisma.user.update({ where: { id: u.id }, data: { preferences_json: JSON.stringify(updated) } });
      applied.push({ id: u.id, auto_apply: updated.auto_apply, auto_submit: updated.auto_submit });
    }
    return applied;
  });

  return NextResponse.json({ success: true, users: result });
}
