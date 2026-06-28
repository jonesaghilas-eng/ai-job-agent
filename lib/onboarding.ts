import { z } from 'zod';
import type { User } from '@prisma/client';
import { runObject } from './ai';
import { resolveLlmForUser } from './ai-tasks';
import { recordCost } from './budget';
import { prisma } from './db';
import { parsePreferences, sanitizePreferences } from './preferences';
import { createNode, deleteNode, getProfileNodes, ProfileKind } from './profile';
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

function parseSalary(s?: string): number | null {
  const digits = clean(s).replace(/[^\d]/g, '');
  return digits ? Number(digits) : null;
}

/**
 * Persist intake answers: structured fields → preferences (search/filter), and
 * the narrative answers → grounded ProfileNodes (used by scoring/letters and as
 * the anti-hallucination source). Re-running intake replaces prior onboarding
 * nodes rather than duplicating them.
 */
export async function saveIntake(user: User, answers: IntakeAnswers): Promise<void> {
  const current = parsePreferences(user.preferences_json);
  const remote = /distans|remote/i.test(answers.remote_pref || '')
    ? true
    : /på plats|on.?site|kontor/i.test(answers.remote_pref || '')
      ? false
      : current.remote;
  const prefs = sanitizePreferences(
    {
      current_role: clean(answers.current_role),
      queries: splitList(answers.desired_roles), // later refined by synthesizeStrategy
      locations: splitList(answers.location),
      seniority: clean(answers.seniority) ? [clean(answers.seniority)] : current.seniority,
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
  await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(prefs) } });

  const existing = await getProfileNodes(user.id);
  await Promise.all(
    existing.filter((n) => n.source === ONBOARDING_SOURCE).map((n) => deleteNode(user.id, n.id)),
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
  for (const s of specs) {
    if (clean(s.text)) {
      await createNode({ userId: user.id, kind: s.kind, key: s.key, text: clean(s.text), source: ONBOARDING_SOURCE });
    }
  }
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
      'A grounded positioning summary (3-5 sentences): how to truthfully present this candidate for these roles and what to emphasize — using ONLY their real CV and answers.',
    ),
});
export type Strategy = z.infer<typeof strategySchema>;

/**
 * Synthesize a grounded search & application strategy from the candidate's real
 * CV + intake answers. Sets the search queries the agent runs AND a positioning
 * summary injected into scoring + every cover letter. Strictly grounded: the
 * prompt forbids inventing anything not present in the inputs.
 */
export async function synthesizeStrategy(user: User): Promise<Strategy> {
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('No active API key — add one in Settings first.');

  const prefs = parsePreferences(user.preferences_json);
  const nodes = await getProfileNodes(user.id);
  const intake = nodes
    .filter((n) => n.source === ONBOARDING_SOURCE)
    .map((n) => `${n.key}: ${(n.value as { text?: string } | null)?.text ?? ''}`)
    .join('\n');

  const { object, usage } = await runObject(llm.cover, {
    schema: strategySchema,
    system:
      "You are an expert Swedish career strategist. From the candidate's real CV and their own intake answers, decide (1) the best generic job-title search queries to find matching roles on a Swedish job board, and (2) a truthful positioning strategy. " +
      'CRITICAL: ground everything ONLY in the provided CV and answers. Never invent skills, titles, or experience the candidate did not state. If they are changing careers, base the queries on their DESIRED roles but position them honestly using their real, transferable experience. Strictly respect anything they said must NOT be claimed about them.',
    prompt: `CV:\n${user.cv_text || '(none provided)'}\n\nIntake answers:\n${intake || '(none)'}\n\nStated desired roles: ${prefs.queries.join(', ') || '(none)'}`,
    tags: ['strategy'],
  });
  await recordCost({ runId: 'adhoc-onboarding', node: 'STRATEGY', model: llm.cover.model, usage });

  const updated = sanitizePreferences({ queries: object.queries, strategy: object.positioning }, prefs);
  await prisma.user.update({ where: { id: user.id }, data: { preferences_json: JSON.stringify(updated) } });
  return object;
}

/** Onboarding is complete once there's a CV and at least one target role. */
export function isOnboarded(user: Pick<User, 'cv_text' | 'preferences_json'>): boolean {
  const prefs = parsePreferences(user.preferences_json);
  return Boolean(clean(user.cv_text)) && prefs.queries.length > 0;
}
