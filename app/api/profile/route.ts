import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { withUser } from '@/lib/with-tenant';
import { isProviderId, providerFromModel } from '@/lib/ai';
import { parsePreferences, sanitizePreferences } from '@/lib/preferences';
import { compileAndPersistProfile } from '@/lib/profile-compiler';
import { mutatePreferences } from '@/lib/preferences-store';
import { getProfile, setPersonal, setContact, setEducation, setWork, setSkills, setLanguages, setCoverLetters, setAnswers } from '@/lib/profile';
import { syncCandidateMemory } from '@/lib/profile-memory';
import { logger } from '@/lib/logger';

export async function GET() {
  return withUser(async (user) => {
    const [jobs, applications, waitpoints, applyRuns, sections] = await Promise.all([
      prisma.job.count(),
      prisma.application.count(),
      prisma.waitpoint.count({ where: { status: 'OPEN' } }),
      prisma.applyRun.count(),
      getProfile(user),
    ]);
    return NextResponse.json({
      success: true,
      profile: {
        id: user.id,
        email: user.email,
        google_email: user.google_email,
        google_name: user.google_name,
        google_picture: user.google_picture,
        google_verified: Boolean(user.google_sub),
        gmail_email: user.gmail_email,
        name: user.name,
        cv_text: user.cv_text,
        has_cv_file: Boolean(user.cv_file && user.cv_filename),
        default_provider: user.default_provider,
        default_model: user.default_model,
        premium_model: user.premium_model,
        counts: { jobs, applications, openWaitpoints: waitpoints, applyRuns },
        preferences: parsePreferences(user.preferences_json),
        sections,
      },
    });
  });
}

export async function PUT(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  return withUser(async (user) => {
    const current = parsePreferences(user.preferences_json);
    const preferences = await mutatePreferences(user.id, (latest) => sanitizePreferences(body.preferences, latest));

    // Update profile sections if provided.
    const sections = body.sections as Record<string, unknown> | undefined;
    if (sections && typeof sections === 'object' && !Array.isArray(sections)) {
      const tasks: Promise<unknown>[] = [];
      if (sections.personal && typeof sections.personal === 'object') {
        tasks.push(setPersonal(user.id, sections.personal as Record<string, unknown>));
      }
      if (sections.contact && typeof sections.contact === 'object') {
        tasks.push(setContact(user.id, sections.contact as Record<string, unknown>));
      }
      if (Array.isArray(sections.education)) {
        tasks.push(setEducation(user.id, sections.education as Record<string, unknown>[]));
      }
      if (Array.isArray(sections.work)) {
        tasks.push(setWork(user.id, sections.work as Record<string, unknown>[]));
      }
      if (Array.isArray(sections.skills)) {
        tasks.push(setSkills(user.id, sections.skills as Record<string, unknown>[]));
      }
      if (Array.isArray(sections.languages)) {
        tasks.push(setLanguages(user.id, sections.languages as Record<string, unknown>[]));
      }
      if (Array.isArray(sections.coverLetters)) {
        tasks.push(setCoverLetters(user.id, sections.coverLetters as Record<string, unknown>[]));
      }
      if (Array.isArray(sections.answers)) {
        tasks.push(setAnswers(user.id, sections.answers as Record<string, unknown>[]));
      }
      await Promise.all(tasks);
    }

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
    'preferred_companies', 'exclude_companies', 'exclude_keywords',
    'work_authorization', 'must_not_claim', 'tone',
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
      logger.error('Profile compilation failed:', { error: error instanceof Error ? error.message : String(error) });
    }
  }

    const sectionsUpdated = await getProfile(updated);
    await syncCandidateMemory(updated);

    return NextResponse.json({
      success: true,
      profile: {
        name: updated.name,
        cv_text: updated.cv_text,
        default_provider: updated.default_provider,
        default_model: updated.default_model,
        premium_model: updated.premium_model,
        preferences: resolvedPreferences,
        sections: sectionsUpdated,
      },
    });
  });
}
