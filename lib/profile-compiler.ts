import { z } from 'zod';
import type { User } from '@prisma/client';
import { runObject } from './ai';
import { resolveLlmForUser } from './ai-tasks';
import { prisma } from './db';
import { externalPreferenceSummary, parsePreferences, sanitizePreferences } from './preferences';
import { getProfileNodes, nodeText, getApplyProfile, type ApplyProfile } from './profile';
import { externalModelCandidateSnapshot, syncCandidateMemory } from './profile-memory';
import { logger } from '@/lib/logger';

const compiledProfileSchema = z.object({
  summary: z.string(),
  targetRoles: z.array(z.string()).max(8),
  keySellingPoints: z.array(z.string()).max(8),
  relevantExperience: z.array(z.object({
    role: z.string(),
    company: z.string(),
    highlights: z.array(z.string()).max(4),
  })).max(8),
  constraints: z.array(z.string()).max(8),
  tone: z.string(),
});

export type CompiledProfile = z.infer<typeof compiledProfileSchema>;

type CompilableUser = Pick<
  User,
  'id' | 'name' | 'email' | 'gmail_email' | 'cv_text' | 'cv_filename' | 'cv_mime' | 'cv_file' | 'preferences_json' | 'default_provider' | 'default_model' | 'premium_model'
>;

export async function compileProfile(user: CompilableUser): Promise<CompiledProfile> {
  const prefs = parsePreferences(user.preferences_json);
  const nodes = await getProfileNodes(user.id);
  const llm = await resolveLlmForUser(user);
  const applyProfile = await getApplyProfile(user as User);
  if (!llm) return compileProfileHeuristic(user, applyProfile, nodes.map(nodeText));
  await syncCandidateMemory(user as User);
  const candidateFacts = await externalModelCandidateSnapshot(user.id);
  if (candidateFacts.length === 0) {
    return compileProfileHeuristic(user, applyProfile, nodes.map(nodeText));
  }
  const factRefs = candidateFacts
    .map((fact) => `[FACT ${fact.sourceId}] ${fact.canonicalKey}: ${fact.value}`)
    .join('\n');

  try {
    // Profile compilation is a high-volume structured text task. Keep the
    // vision/browser model out of this path; the fast structured model is both
    // cheaper and substantially less prone to delaying the Strategy screen.
    const { object } = await runObject(llm.search, {
      schema: compiledProfileSchema,
      system:
        'Du är en svensk karriärstrateg. Bygg en kort, strukturerad kandidatprofil som förbättrar jobbsökning och poängsättning. ' +
        'Använd endast de verifierade, datareducerade kandidatreferenserna och de uttryckliga sökpreferenserna. Hitta aldrig på titlar, färdigheter, examen, egenskaper eller resultat. Skriv på svenska.',
      prompt: [
        `VERIFIERADE KANDIDATREFERENSER:\n${factRefs.slice(0, 14_000)}`,
        `ICKE-KÄNSLIGA SÖKPREFERENSER:\n${externalPreferenceSummary(prefs).slice(0, 8_000)}`,
      ].join('\n\n'),
      tags: ['profile_compile_verified_facts_v2'],
      budget: { runId: 'adhoc-profile', node: 'PROFILE_COMPILE' },
    });
    return object;
  } catch (error) {
    logger.error('Structured profile compilation failed; using heuristic fallback:', { error: error instanceof Error ? error.message : String(error) });
    return compileProfileHeuristic(user, applyProfile, nodes.map(nodeText));
  }
}

export function compileProfileHeuristic(
  user: Pick<User, 'cv_text' | 'preferences_json'>,
  applyProfile: ApplyProfile,
  nodeLines: string[] = [],
): CompiledProfile {
  const prefs = parsePreferences(user.preferences_json);
  const cvLines = (user.cv_text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 20 && line.length < 240);
  const summary = prefs.strategy || cvLines.slice(0, 3).join(' ') ||
    `${prefs.current_role || 'Kandidat'} som söker ${prefs.queries.join(', ') || 'nya roller'}.`;
  const facts = [...Object.entries(applyProfile).map(([key, value]) => `${key}: ${value}`), ...nodeLines];

  return {
    summary: summary.slice(0, 900),
    targetRoles: prefs.queries.slice(0, 8),
    keySellingPoints: [
      ...facts.slice(0, 5),
      ...(prefs.languages.length ? [`Arbetsspråk: ${prefs.languages.join(', ')}`] : []),
    ].slice(0, 8),
    relevantExperience: [],
    constraints: [
      ...(prefs.exclude_keywords.length ? [`Undvik: ${prefs.exclude_keywords.join(', ')}`] : []),
      ...(prefs.must_not_claim ? [`Påstå aldrig: ${prefs.must_not_claim}`] : []),
      ...(prefs.work_authorization ? [`Arbetsrätt: ${prefs.work_authorization}`] : []),
    ],
    tone: prefs.tone || 'Professionell, personlig och konkret',
  };
}

export function renderCompiledProfile(profile: CompiledProfile): string {
  const lines = ['KANDIDATPROFIL', profile.summary.trim()];
  if (profile.targetRoles.length) lines.push('', 'Målroller:', ...profile.targetRoles.map((role) => `• ${role}`));
  if (profile.keySellingPoints.length) lines.push('', 'Styrkor:', ...profile.keySellingPoints.map((point) => `• ${point}`));
  if (profile.relevantExperience.length) {
    lines.push('', 'Relevant erfarenhet:');
    for (const experience of profile.relevantExperience) {
      lines.push(`${experience.role} — ${experience.company}`);
      lines.push(...experience.highlights.map((highlight) => `• ${highlight}`));
    }
  }
  if (profile.constraints.length) lines.push('', 'Begränsningar / guardrails:', ...profile.constraints.map((item) => `• ${item}`));
  if (profile.tone) lines.push('', `Ton: ${profile.tone}`);
  return lines.join('\n').trim();
}

export async function persistCompiledProfile(
  user: Pick<User, 'id' | 'preferences_json'>,
  profile: CompiledProfile,
): Promise<string> {
  const rendered = renderCompiledProfile(profile);
  const prefs = parsePreferences(user.preferences_json);
  const next = sanitizePreferences({ compiled_profile: rendered }, prefs);
  const result = await prisma.user.updateMany({
    where: { id: user.id, preferences_json: user.preferences_json },
    data: { preferences_json: JSON.stringify(next) },
  });
  if (result.count !== 1) throw new Error('PROFILE_CHANGED_DURING_COMPILATION');
  return rendered;
}

export async function compileAndPersistProfile(userId: string): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const compiled = await compileProfile(user);
    try {
      return await persistCompiledProfile(user, compiled);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'PROFILE_CHANGED_DURING_COMPILATION') throw error;
    }
  }
  throw new Error('Profile changed repeatedly during compilation');
}
