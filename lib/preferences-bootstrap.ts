import type { User } from '@prisma/client';
import { prisma } from './db';
import { parsePreferences, sanitizePreferences, type Preferences } from './preferences';
import { compileProfile, compileProfileHeuristic, renderCompiledProfile } from './profile-compiler';
import { getApplyProfile } from './profile';
import { logger } from '@/lib/logger';

function looksEmpty(prefs: Preferences): boolean {
  return (
    prefs.queries.length === 0 &&
    prefs.compiled_profile.trim() === '' &&
    prefs.current_role.trim() === '' &&
    prefs.strategy.trim() === '' &&
    prefs.locations.length === 0 &&
    prefs.industries.length === 0 &&
    prefs.seniority.length === 0
  );
}

function deriveLocations(cv: string): string[] {
  const found = new Set<string>();
  const cities = [
    'stockholm', 'göteborg', 'malmö', 'uppsala', 'linköping', 'västerås', 'örebro',
    'norrköping', 'helsingborg', 'jönköping', 'umeå', 'lund', 'borås', 'sundsvall',
    'gävle', 'eskilstuna', 'halmstad', 'växjö', 'karlstad', 'kristianstad', 'trollhättan',
  ];
  const hay = cv.toLowerCase();
  for (const city of cities) {
    if (hay.includes(city)) found.add(city[0].toUpperCase() + city.slice(1));
  }
  return Array.from(found);
}

function deriveSeniority(cv: string): string[] {
  const hay = cv.toLowerCase();
  if (/junior|entry[- ]?level|nyexaminerad|trainee/i.test(hay)) return ['junior'];
  if (/senior|erfaren|ledande|chef|manager|specialist/i.test(hay)) return ['senior'];
  return ['medior'];
}

/**
 * If the user has a CV but no usable search preferences, auto-bootstrap a
 * minimal preference object from the CV. This lets the agent run "out of the box"
 * without forcing the user through a manual setup wizard.
 *
 * The bootstrap is conservative: it only writes when preferences look empty,
 * and it marks the result so the UI can show "auto-generated" and the user
 * can refine later.
 */
export async function bootstrapPreferencesIfNeeded(
  user: User,
): Promise<{ user: User; prefs: Preferences; bootstrapped: boolean }> {
  const prefs = parsePreferences(user.preferences_json);
  const cv = (user.cv_text ?? '').trim();

  if (!looksEmpty(prefs) || !cv) {
    return { user, prefs, bootstrapped: false };
  }

  const compiled = await compileProfile(user).catch(async (error) => {
    logger.error('[bootstrap] profile compilation failed, using heuristic:', { error: error instanceof Error ? error.message : String(error) });
    const applyProfile = await getApplyProfile(user);
    return compileProfileHeuristic(user, applyProfile, []);
  });

  const locations = prefs.locations.length ? prefs.locations : deriveLocations(cv);
  const seniority = prefs.seniority.length ? prefs.seniority : deriveSeniority(cv);
  const queries = compiled.targetRoles.length
    ? compiled.targetRoles.slice(0, 8)
    : ['säljare', 'kundtjänst', 'retail'];

  const next = sanitizePreferences(
    {
      queries,
      locations,
      seniority,
      compiled_profile: renderCompiledProfile(compiled),
      current_role: compiled.targetRoles[0] ?? '',
      strategy: compiled.summary.slice(0, 500),
      tone: compiled.tone || prefs.tone,
      auto_apply: false,
      auto_submit: false,
      apply_account_auto_create: false,
      auto_bootstrapped: true,
    },
    prefs,
  );

  await prisma.user.update({
    where: { id: user.id },
    data: { preferences_json: JSON.stringify(next) },
  });

  const refreshedUser = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
  return { user: refreshedUser, prefs: next, bootstrapped: true };
}
