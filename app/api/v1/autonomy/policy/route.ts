import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import {
  getAutonomyPolicy,
  policyHash,
  AUTONOMY_POLICY_VERSION,
  type AutonomyPolicyInput,
} from '@/lib/autonomy/policy';
import { parsePreferences } from '@/lib/preferences';
import { expirePendingApprovals } from '@/lib/apply/submission-approval';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const updateSchema = z.object({
  mode: z.enum(['OFF', 'REVIEW_EACH', 'AUTONOMOUS']).optional(),
  enabled: z.boolean().optional(),
  paused: z.boolean().optional(),
  maxDailySubmits: z.number().int().min(0).max(3).optional(),
  minScoreThreshold: z.number().int().min(0).max(100).optional(),
  budgetDayUsd: z.number().min(0).max(0.03).optional(),
  budgetMissionUsd: z.number().min(0).max(0.01).optional(),
  budgetVisionUsd: z.number().min(0).max(0.005).optional(),
  submitConsent: z.boolean().optional(),
  emailSendConsent: z.boolean().optional(),
  portalAccountConsent: z.boolean().optional(),
  cvUploadConsent: z.boolean().optional(),
  termsConsent: z.boolean().optional(),
});

export async function GET() {
  return withUser(async (user) => {
    const prefs = parsePreferences(user.preferences_json ?? undefined);
    const policy = getAutonomyPolicy(prefs);
    return NextResponse.json(
      { success: true, policy, policyHash: policyHash(policy) },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  });
}

export async function PUT(req: Request) {
  const parsed = updateSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Ogiltiga policyinställningar', issues: parsed.error.flatten() }, { status: 400 });
  }
  return withUser(async (user) => {
    const prefs = parsePreferences(user.preferences_json ?? undefined);
    const input: AutonomyPolicyInput = { ...prefs };

    if (parsed.data.mode !== undefined) {
      input.autonomy_mode = parsed.data.mode;
      // Switching to OFF expires all pending approvals.
      if (parsed.data.mode === 'OFF') {
        await expirePendingApprovals(user.id);
      }
    }
    if (parsed.data.enabled !== undefined) input.autonomy_enabled = parsed.data.enabled;
    if (parsed.data.paused !== undefined) input.autonomy_paused = parsed.data.paused;
    if (parsed.data.maxDailySubmits !== undefined) input.max_daily_submits = parsed.data.maxDailySubmits;
    if (parsed.data.minScoreThreshold !== undefined) input.min_score_threshold = parsed.data.minScoreThreshold;
    if (parsed.data.budgetDayUsd !== undefined) input.budget_day_usd = parsed.data.budgetDayUsd;
    if (parsed.data.budgetMissionUsd !== undefined) input.budget_mission_usd = parsed.data.budgetMissionUsd;
    if (parsed.data.budgetVisionUsd !== undefined) input.budget_vision_usd = parsed.data.budgetVisionUsd;
    if (parsed.data.submitConsent !== undefined) {
      input.submit_consent_version = parsed.data.submitConsent ? AUTONOMY_POLICY_VERSION : '';
      if (!parsed.data.submitConsent) await expirePendingApprovals(user.id);
    }
    if (parsed.data.emailSendConsent !== undefined) {
      input.email_send_consent_version = parsed.data.emailSendConsent ? AUTONOMY_POLICY_VERSION : '';
    }
    if (parsed.data.portalAccountConsent !== undefined) input.portal_account_consent_version = parsed.data.portalAccountConsent ? AUTONOMY_POLICY_VERSION : '';
    if (parsed.data.cvUploadConsent !== undefined) input.cv_upload_consent_version = parsed.data.cvUploadConsent ? AUTONOMY_POLICY_VERSION : '';
    if (parsed.data.termsConsent !== undefined) input.terms_consent_version = parsed.data.termsConsent ? AUTONOMY_POLICY_VERSION : '';

    // Always pin the policy version so mismatches are detectable.
    input.autonomy_policy_version = AUTONOMY_POLICY_VERSION;

    // Consent records a right; choosing AUTONOMOUS activates it. Onboarding
    // may pre-consent rights while remaining REVIEW_EACH, which must never
    // silently turn on legacy auto-submit/auto-email switches.
    input.auto_submit = input.autonomy_mode === 'AUTONOMOUS'
      && input.submit_consent_version === AUTONOMY_POLICY_VERSION;
    input.auto_apply = input.autonomy_mode === 'AUTONOMOUS'
      && input.email_send_consent_version === AUTONOMY_POLICY_VERSION;

    // Merge input over existing preferences JSON.
    const existing: Record<string, unknown> = (() => {
      try { return JSON.parse(user.preferences_json ?? '{}'); }
      catch { return {}; }
    })();
    const merged = { ...existing, ...input };
    await prisma.user.update({
      where: { id: user.id },
      data: { preferences_json: JSON.stringify(merged) },
    });

    const policy = getAutonomyPolicy(input);
    return NextResponse.json({ success: true, policy, policyHash: policyHash(policy) });
  });
}
