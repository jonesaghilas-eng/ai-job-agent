import { NextResponse } from 'next/server';
import { withUser } from '@/lib/with-tenant';
import { prisma } from '@/lib/db';
import { parsePreferences, sanitizePreferences, searchQueries } from '@/lib/preferences';
import { listEnabledSources } from '@/lib/sources';
import { PROVIDERS, isProviderId } from '@/lib/providers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The session "plan": what the agent will do if you press Start right now —
 * which roles it searches, where, and whether it's ready (CV + key + a target).
 */
export async function GET() {
  return withUser(async (user) => {
    const prefs = parsePreferences(user.preferences_json);
    const queries = prefs.queries.length ? searchQueries(prefs) : [];

    // Only real LLM keys — the ApiKey table also holds non-LLM secrets (Telegram
    // token, session cookies) which must not be mistaken for the provider key.
    const preferredProvider = user.default_provider && isProviderId(user.default_provider)
      ? user.default_provider
      : null;
    const key =
      (preferredProvider
        ? await prisma.apiKey.findFirst({
            where: { user_id: user.id, is_active: true, provider: preferredProvider },
            orderBy: { updated_at: 'desc' },
          })
        : null) ??
      (await prisma.apiKey.findFirst({
        where: { user_id: user.id, is_active: true, provider: { in: Object.keys(PROVIDERS) } },
        orderBy: { updated_at: 'desc' },
      }));

    // Models the user can pick from for THIS run (cover-letter model). Derived from
    // their active key's provider, de-duped by id. Scoring stays on a JSON-safe
    // model regardless, so any pick here is safe. `expensive` drives the estimate.
    const providerId = key && isProviderId(key.provider) ? key.provider : null;
    const seen = new Set<string>();
    const models = providerId
      ? PROVIDERS[providerId].models
          .filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)))
          .map((m) => ({ id: m.id, label: m.label, expensive: m.id.includes('reasoner') || m.tier === 'premium' }))
      : [];
    // Prefer the user's saved cover-letter model if it's available for this provider.
    const defaultModel =
      user.premium_model && models.some((m) => m.id === user.premium_model)
        ? user.premium_model
        : models[0]?.id ?? null;

    return NextResponse.json({
      queries,
      sources: listEnabledSources(),
      hasCv: Boolean(user.cv_text && user.cv_text.trim()),
      hasKey: Boolean(key),
      models,
      defaultModel,
      minScore: prefs.min_score,
      strategy: prefs.strategy || '',
      autoApply: prefs.auto_apply,
      autoSubmit: prefs.auto_submit,
      quietHours: prefs.quiet_hours,
      dailyApplyCap: prefs.daily_apply_cap,
      gmailConnected: Boolean(user.gmail_refresh_token),
      canAutoSend:
        Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && user.gmail_refresh_token) ||
        Boolean(process.env.RESEND_API_KEY && process.env.APPLY_FROM_EMAIL),
    });
  });
}

/** Toggle auto-apply (email) and/or autonomous submit (browser) modes. */
export async function POST(req: Request) {
  let body: { autoApply?: boolean; autoSubmit?: boolean; quietHours?: string; dailyApplyCap?: number };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid body' }, { status: 400 });
  }
  return withUser(async (user) => {
    const current = parsePreferences(user.preferences_json);
    const patch: Record<string, boolean | string | number> = {};
    if (typeof body.autoApply === 'boolean') patch.auto_apply = body.autoApply;
    if (typeof body.autoSubmit === 'boolean') patch.auto_submit = body.autoSubmit;
    if (typeof body.quietHours === 'string') patch.quiet_hours = body.quietHours;
    if (typeof body.dailyApplyCap === 'number') patch.daily_apply_cap = body.dailyApplyCap;
    const updated = sanitizePreferences(patch, current);
    await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(updated) } });
    return NextResponse.json({ success: true, autoApply: updated.auto_apply, autoSubmit: updated.auto_submit, quietHours: updated.quiet_hours, dailyApplyCap: updated.daily_apply_cap });
  });
}
