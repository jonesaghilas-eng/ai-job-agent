import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { withUser } from '@/lib/with-tenant';
import { isProviderId, providerFromModel } from '@/lib/ai';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { compileAndPersistProfile } from '@/lib/profile-compiler';
import { mutatePreferences } from '@/lib/preferences-store';

export async function GET() {
  return withUser(async (user) => {
    const [jobs, applications, waitpoints, applyRuns] = await Promise.all([
      prisma.job.count(),
      prisma.application.count(),
      prisma.waitpoint.count({ where: { status: 'OPEN' } }),
      prisma.applyRun.count(),
    ]);
    return NextResponse.json({
      success: true,
      profile: {
        id: user.id,
        email: user.email,
        gmail_email: user.gmail_email,
        name: user.name,
        cv_text: user.cv_text,
        default_provider: user.default_provider,
        default_model: user.default_model,
        premium_model: user.premium_model,
        counts: { jobs, applications, openWaitpoints: waitpoints, applyRuns },
        preferences: parsePreferences(user.preferences_json),
      },
    });
  });
}

export async function PUT(req: Request) {
  const user = await getCurrentUser();
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const current = parsePreferences(user.preferences_json);
  const preferences = await mutatePreferences(user.id, (latest) => sanitizePreferences(body.preferences, latest));

  // Model fields are optional; only persist valid gateway ids / provider slugs.
  const defaultProvider =
    typeof body.default_provider === 'string' && isProviderId(body.default_provider)
      ? body.default_provider
      : user.default_provider;
  const defaultModel =
    typeof body.default_model === 'string' && providerFromModel(body.default_model)
      ? body.default_model
      : user.default_model;
  const premiumModel =
    typeof body.premium_model === 'string' && providerFromModel(body.premium_model)
      ? body.premium_model
      : user.premium_model;

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : user.name,
      cv_text: typeof body.cv_text === 'string' ? body.cv_text : user.cv_text,
      default_provider: defaultProvider,
      default_model: defaultModel,
      premium_model: premiumModel,
    },
  });

  let resolvedPreferences = preferences;
  const cvChanged = typeof body.cv_text === 'string' && body.cv_text !== user.cv_text;
  const compilationPreferencesChanged = [
    'queries', 'locations', 'languages', 'strategy', 'must_have',
    'exclude_keywords', 'work_authorization', 'must_not_claim', 'tone',
  ].some((key) => JSON.stringify(current[key as keyof typeof current]) !== JSON.stringify(preferences[key as keyof typeof preferences]));

  if (cvChanged && !updated.cv_text.trim()) {
    resolvedPreferences = await mutatePreferences(user.id, (latest) =>
      sanitizePreferences({ compiled_profile: '' }, latest));
  } else if (updated.cv_text.trim() && (cvChanged || compilationPreferencesChanged)) {
    try {
      await compileAndPersistProfile(updated.id);
      const refreshed = await prisma.user.findUnique({ where: { id: updated.id }, select: { preferences_json: true } });
      resolvedPreferences = parsePreferences(refreshed?.preferences_json);
    } catch (error) {
      console.error('Profile compilation failed:', error);
    }
  }

  return NextResponse.json({
    success: true,
    profile: {
      name: updated.name,
      cv_text: updated.cv_text,
      default_provider: updated.default_provider,
      default_model: updated.default_model,
      premium_model: updated.premium_model,
      preferences: resolvedPreferences,
    },
  });
}
