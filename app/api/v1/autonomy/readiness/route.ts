import { NextResponse } from 'next/server';
import { getProfileReadiness } from '@/lib/readiness';
import { getAutonomyPolicy, AUTONOMY_POLICY_VERSION } from '@/lib/autonomy/policy';
import { parsePreferences } from '@/lib/preferences';
import { isGlobalPauseActive } from '@/lib/runtime-pause';
import { withUser } from '@/lib/with-tenant';
import { buildValidationReceipt } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  return withUser(async (user) => {
    const profile = await getProfileReadiness(user);
    const policy = getAutonomyPolicy(parsePreferences(user.preferences_json));
    const globalPaused = isGlobalPauseActive();
    const validationReceipt = buildValidationReceipt();
    return NextResponse.json({
      success: true,
      readiness: {
        ready: profile.capabilities.autonomyReady,
        capabilities: profile.capabilities,
        profileProgress: profile.profileProgress,
        blockers: profile.blockers,
        globalPaused,
        policyVersion: AUTONOMY_POLICY_VERSION,
        mode: policy.mode,
        enabled: policy.enabled,
        paused: policy.paused,
        consents: policy.consents,
        maxDailySubmits: policy.maxDailySubmits,
        budgets: policy.budgets,
        validationReceipt,
      },
    }, { headers: { 'Cache-Control': 'no-store' } });
  });
}
