import { z } from 'zod';
import type { User } from '@prisma/client';
import { runObject } from './ai';
import { resolveLlmForUser } from './ai-tasks';
import { prisma } from './db';
import { parsePreferences, sanitizePreferences } from './preferences';
import { clearProfileNodeCache, ProfileKind } from './profile';
import {
  externalModelCandidateSnapshot,
  syncCandidateMemory,
  upsertCandidateFact,
} from './profile-memory';
import { INTAKE_FIELDS, type IntakeField } from './intake-fields';

export { INTAKE_FIELDS, type IntakeField };

/**
 * Onboarding = the foundation for everything the agent does.
 *
 * A curated, professional intake (the "compiled most important questions") gives
 * the AI exactly what it needs to (1) search the RIGHT jobs and (2) tailor every
 * application truthfully. The candidate answers in their own words; those answers
 * become the grounded source of truth. From CV + answers we synthesize an explicit
 * strategy (search queries + positioning) — the AI never invents beyond the inputs.
 */

export type IntakeAnswers = Record<string, string>;

const ONBOARDING_SOURCE = 'onboarding';

const clean = (s?: string): string => (s || '').trim();
const splitList = (s?: string): string[] =>
  clean(s)
    .split(/[,\n;]+/)
    .map((x) => x.trim())
    .filter(Boolean);

export function parseSalary(s?: string): number | null {
  const match = clean(s).toLowerCase().replace(/\s/g, '').match(/(\d+(?:[.,]\d+)?)\s*(k|tusen)?/);
  if (!match) return null;
  const value = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(value)) return null;
  const abbreviated = Boolean(match[2]) || (value < 1_000 && /(?:^|\d)k(?:\b|$)/.test(clean(s).toLowerCase()));
  return Math.round(value * (abbreviated ? 1_000 : 1));
}

export function parseRemoteMode(s?: string): 'any' | 'remote' | 'hybrid' | 'onsite' {
  const value = clean(s).toLowerCase();
  if (/hybrid|blandat|både.*distans|distans.*kontor/.test(value)) return 'hybrid';
  if (/distans|remote|hemifrån/.test(value)) return 'remote';
  if (/på plats|on.?site|kontor/.test(value)) return 'onsite';
  return 'any';
}

/**
 * Persist intake answers: structured fields → preferences (search/filter), and
 * the narrative answers → grounded ProfileNodes (used by scoring/letters and as
 * the anti-hallucination source). Re-running intake replaces prior onboarding
 * nodes rather than duplicating them.
 */
export async function saveIntake(user: User, answers: IntakeAnswers): Promise<void> {
  const current = parsePreferences(user.preferences_json);
  const parsedRemote = parseRemoteMode(answers.remote_pref);
  const remote = parsedRemote === 'any' ? current.remote : parsedRemote;
  const prefs = sanitizePreferences(
    {
      current_role: clean(answers.current_role),
      queries: splitList(answers.desired_roles), // later refined by synthesizeStrategy
      locations: splitList(answers.location),
      seniority: clean(answers.desired_level || answers.seniority)
        ? [clean(answers.desired_level || answers.seniority)]
        : current.seniority,
      languages: splitList(answers.languages),
      industries: splitList(answers.industries_target),
      exclude_keywords: splitList(answers.dealbreakers),
      min_salary: parseSalary(answers.salary) ?? current.min_salary,
      work_authorization: clean(answers.work_authorization),
      must_not_claim: clean(answers.must_not_claim),
      remote,
      tone: clean(answers.tone) || current.tone,
      // Keep the raw answers so the onboarding wizard reloads exactly what was
      // entered (narrative answers aren't otherwise reconstructable from prefs).
      intake_answers: answers,
    },
    current,
  );
  const specs: Array<{ kind: ProfileKind; key: string; text?: string }> = [
    { kind: ProfileKind.FACT, key: 'Current role', text: answers.current_role },
    { kind: ProfileKind.FACT, key: 'Industries background', text: answers.industries_background },
    { kind: ProfileKind.FACT, key: 'Education', text: answers.education },
    { kind: ProfileKind.PREFERENCE, key: 'Desired roles', text: answers.desired_roles },
    { kind: ProfileKind.PREFERENCE, key: 'Target level', text: answers.desired_level },
    { kind: ProfileKind.PREFERENCE, key: 'Career motivation', text: answers.career_motivation },
    { kind: ProfileKind.EXPERIENCE, key: 'Strengths', text: answers.strengths },
    { kind: ProfileKind.EXPERIENCE, key: 'Key achievements', text: answers.achievements },
    { kind: ProfileKind.EXPERIENCE, key: 'Skills & tools', text: answers.skills },
    { kind: ProfileKind.EXPERIENCE, key: 'Personal qualities', text: answers.soft_skills },
    { kind: ProfileKind.CONSTRAINT, key: 'Work authorization', text: answers.work_authorization },
    { kind: ProfileKind.CONSTRAINT, key: 'Availability', text: answers.availability },
    { kind: ProfileKind.CONSTRAINT, key: 'Dealbreakers', text: answers.dealbreakers },
    { kind: ProfileKind.CONSTRAINT, key: 'Must NOT claim', text: answers.must_not_claim },
    { kind: ProfileKind.ANSWER, key: 'Other context', text: answers.elaboration },
  ];
  // The intake form is an explicit user confirmation, so its factual fields
  // may enter canonical memory as verified truth. Preference-only answers stay
  // in Preferences and free-form context never becomes an application fact.
  // Sensitivity is enforced centrally by upsertCandidateFact, which keeps
  // work authorization, availability, salary and languages host-only.
  const confirmedFacts: Array<{ key: string; value?: string }> = [
    { key: 'current_role', value: answers.current_role },
    { key: 'experience_years', value: answers.seniority },
    { key: 'industries_background', value: answers.industries_background },
    { key: 'education_summary', value: answers.education },
    { key: 'strengths', value: answers.strengths },
    { key: 'achievements', value: answers.achievements },
    { key: 'skills', value: answers.skills },
    { key: 'soft_skills', value: answers.soft_skills },
    { key: 'work_authorization', value: answers.work_authorization },
    { key: 'availability', value: answers.availability },
    { key: 'salary_expectation', value: answers.salary },
    { key: 'languages', value: answers.languages },
  ];
  const presentFacts = confirmedFacts.filter((fact) => clean(fact.value));
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { preferences_json: JSON.stringify(prefs) },
    });
    await tx.profileNode.deleteMany({
      where: { user_id: user.id, source: ONBOARDING_SOURCE },
    });
    const nodes = specs
      .filter((spec) => clean(spec.text))
      .map((spec) => ({
        user_id: user.id,
        kind: spec.kind,
        key: spec.key,
        value: { text: clean(spec.text) },
        source: ONBOARDING_SOURCE,
      }));
    if (nodes.length) await tx.profileNode.createMany({ data: nodes });

    const presentKeys = presentFacts.map((fact) => fact.key);
    await tx.candidateFact.deleteMany({
      where: {
        user_id: user.id,
        source: 'onboarding_manual',
        ...(presentKeys.length ? { key: { notIn: presentKeys } } : {}),
      },
    });
    for (const fact of presentFacts) {
      await upsertCandidateFact({
        userId: user.id,
        key: fact.key,
        value: clean(fact.value),
        source: 'onboarding_manual',
        verified: true,
        confidence: 1,
      }, tx);
    }
  });
  clearProfileNodeCache();
}

const strategySchema = z.object({
  queries: z
    .array(z.string())
    .min(1)
    .max(4)
    .describe('1-4 generic Swedish job titles to search on a Swedish job board, e.g. ["Account Manager","Innesäljare"]'),
  positioning: z
    .string()
    .describe(
      'A grounded positioning summary (3-5 sentences) using only the supplied verified fact references.',
    ),
});
export type Strategy = z.infer<typeof strategySchema>;

/**
 * Synthesize a grounded search strategy from verified, data-reduced fact refs.
 * Raw CV text, free-form intake, identity and sensitive facts never cross the
 * external model boundary.
 */
export async function synthesizeStrategy(user: User): Promise<Strategy> {
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('No active API key — add one in Settings first.');

  const prefs = parsePreferences(user.preferences_json);
  await syncCandidateMemory(user);
  const candidateFacts = await externalModelCandidateSnapshot(user.id);
  if (candidateFacts.length === 0) {
    throw new Error('VERIFIED_CANDIDATE_FACTS_REQUIRED');
  }
  const factRefs = candidateFacts
    .map((fact) => `[FACT ${fact.sourceId}] ${fact.canonicalKey}: ${fact.value}`)
    .join('\n');

  const { object } = await runObject(llm.cover, {
    schema: strategySchema,
    system:
      "You are an expert Swedish career strategist. From verified, data-reduced candidate fact references and explicit target roles, decide (1) the best generic job-title search queries for a Swedish job board and (2) a truthful positioning strategy. " +
      'Ground every candidate statement only in a supplied FACT reference. Never infer or invent skills, titles, experience, credentials, traits, dates, legal status or achievements.',
    prompt: `VERIFIED CANDIDATE FACT REFS:\n${factRefs.slice(0, 14_000)}\n\nSTATED TARGET ROLES:\n${prefs.queries.join(', ') || '(none)'}`,
    tags: ['strategy_verified_facts_v2'],
    budget: { runId: 'adhoc-onboarding', node: 'STRATEGY' },
  });

  const updated = sanitizePreferences({ queries: object.queries, strategy: object.positioning }, prefs);
  await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(updated) } });
  return object;
}

/** Onboarding is complete once there's a CV and at least one target role. */
export function isOnboarded(user: Pick<User, 'cv_text' | 'preferences_json'>): boolean {
  const prefs = parsePreferences(user.preferences_json);
  return Boolean(clean(user.cv_text)) && prefs.queries.length > 0;
}
