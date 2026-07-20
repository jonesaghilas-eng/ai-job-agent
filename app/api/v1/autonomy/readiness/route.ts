import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { getAutonomyPolicy, AUTONOMY_POLICY_VERSION } from '@/lib/autonomy/policy';
import { parsePreferences } from '@/lib/preferences';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  return withUser(async (user) => {
    const prefs = parsePreferences(user.preferences_json ?? undefined);
    const policy = getAutonomyPolicy(prefs);

    // Readiness requires: a non-empty verified profile snapshot and at least
    // one completed discovery run.
    const [activeSnapshot, discoveryCount] = await Promise.all([
      prisma.candidateProfileSnapshot.findFirst({
        where: { user_id: user.id, status: 'ACTIVE' },
        orderBy: { version: 'desc' },
        select: { id: true, version: true, created_at: true },
      }),
      prisma.autopilotRun.count({
        where: { user_id: user.id, run_type: 'DISCOVERY', status: 'COMPLETED' },
      }),
    ]);

    const hasProfile = activeSnapshot !== null;
    const hasDiscovery = discoveryCount > 0;

    const readiness = {
      ready: hasProfile && hasDiscovery && policy.enabled && !policy.paused,
      profileReady: hasProfile,
      discoveryReady: hasDiscovery,
      policyReady: policy.enabled && !policy.paused,
      profileSnapshotVersion: activeSnapshot?.version ?? null,
      discoveryCompletedRuns: discoveryCount,
      policyVersion: AUTONOMY_POLICY_VERSION,
      mode: policy.mode,
      consents: policy.consents,
      maxDailySubmits: policy.maxDailySubmits,
      budgets: policy.budgets,
      checks: {
        hasProfile,
        hasDiscovery,
        policyEnabled: policy.enabled,
        policyNotPaused: !policy.paused,
        submitConsented: policy.consents.submit === AUTONOMY_POLICY_VERSION,
      },
    };

    return NextResponse.json(
      { success: true, readiness },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  });
}
