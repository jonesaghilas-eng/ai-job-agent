import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { checkWorkerAuth } from '@/lib/worker-auth';
import { runAsOperator, setOperator } from '@/lib/tenant';
import { parsePreferences } from '@/lib/preferences';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Runtime automation settings for the worker — user-configured in the app
 * (Kör agenten → Automation & schema) and polled by the worker so quiet hours
 * and the daily cap apply LIVE, no restart. With multiple user rows (legacy +
 * OAuth) the most conservative values win: any quiet-hours window set, lowest cap.
 */
export async function GET(req: Request) {
  const unauthorized = checkWorkerAuth(req);
  if (unauthorized) return unauthorized;
  setOperator();

  const result = await runAsOperator(async () => {
    const users = await prisma.user.findMany({ select: { preferences_json: true }, orderBy: { created_at: 'asc' } });
    let quietHours = '';
    let dailyApplyCap = 40;
    let capSet = false;
    for (const u of users) {
      const p = parsePreferences(u.preferences_json);
      if (p.quiet_hours && !quietHours) quietHours = p.quiet_hours;
      if (!capSet || p.daily_apply_cap < dailyApplyCap) { dailyApplyCap = p.daily_apply_cap; capSet = true; }
    }
    return { quietHours, dailyApplyCap };
  });

  return NextResponse.json({ success: true, ...result });
}
