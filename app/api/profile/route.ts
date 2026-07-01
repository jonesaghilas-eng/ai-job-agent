import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { withUser } from '@/lib/with-tenant';
import { isProviderId, providerFromModel } from '@/lib/ai';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';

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
  const preferences = sanitizePreferences(body.preferences, current);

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
      preferences_json: JSON.stringify(preferences),
      default_provider: defaultProvider,
      default_model: defaultModel,
      premium_model: premiumModel,
    },
  });

  return NextResponse.json({
    success: true,
    profile: {
      name: updated.name,
      cv_text: updated.cv_text,
      default_provider: updated.default_provider,
      default_model: updated.default_model,
      premium_model: updated.premium_model,
      preferences,
    },
  });
}
