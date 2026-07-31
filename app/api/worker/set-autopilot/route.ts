import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Emergency operator shutdown for autonomy flags. Enabling irreversible
 * rights is intentionally unavailable over the worker channel; it requires
 * the authenticated desktop UI and version-bound consent.
 */
export async function POST(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  const body = await req.json().catch(() => ({})) as { autoApply?: boolean; autoSubmit?: boolean };
  if (typeof body.autoApply !== 'boolean' && typeof body.autoSubmit !== 'boolean') {
    return NextResponse.json({ success: false, error: 'Nothing to set' }, { status: 400 });
  }
  if (body.autoApply === true || body.autoSubmit === true) {
    return NextResponse.json({ success: false, error: 'CONSENT_REQUIRED_IN_DESKTOP_UI' }, { status: 403 });
  }

  const result = await runAsOperator(async () => {
    const users = await prisma.user.findMany({ select: { id: true, preferences_json: true } });
    const applied: Array<{ id: string; auto_apply: boolean; auto_submit: boolean }> = [];
    for (const u of users) {
      const current = parsePreferences(u.preferences_json);
      const patch: Record<string, boolean | string> = {};
      if (typeof body.autoApply === 'boolean') {
        patch.auto_apply = false;
      }
      if (typeof body.autoSubmit === 'boolean') {
        patch.auto_submit = false;
        patch.submit_consent_version = '';
        patch.autonomy_mode = 'OFF';
        patch.autonomy_enabled = false;
      }
      const updated = sanitizePreferences(patch, current);
      await prisma.user.update({ where: { id: u.id }, data: { preferences_json: JSON.stringify(updated) } });
      applied.push({ id: u.id, auto_apply: updated.auto_apply, auto_submit: updated.auto_submit });
    }
    return applied;
  });

  return NextResponse.json({ success: true, users: result });
}
