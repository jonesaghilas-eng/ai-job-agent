import { z } from 'zod';
import type { User } from '@prisma/client';
import { runObject } from './ai';
import { resolveLlmForUser } from './ai-tasks';
import { recordCost } from './budget';
import { parsePreferences, preferenceSummary } from './preferences';

/**
 * AI-driven intake interview. Instead of a static form, the agent reads the CV +
 * stated preferences and asks the specific, critical questions whose answers it
 * NEEDS to (1) target the best-matched jobs and (2) write truthful applications
 * without inventing anything. The answers are stored as grounded profile nodes,
 * so later scoring/letters draw on facts the candidate actually confirmed —
 * which is the anti-hallucination mechanism: ask, don't assume.
 */

const questionSchema = z.object({
  questions: z
    .array(
      z.object({
        question: z.string(),
        why: z.string().describe('Why this matters for search quality or truthful tailoring'),
        category: z.enum(['fact', 'preference', 'constraint', 'answer']),
      }),
    )
    .min(5),
});
export type IntakeQuestions = z.infer<typeof questionSchema>;

export async function generateIntakeQuestions(user: User): Promise<IntakeQuestions> {
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('No active API key — add one in Settings to run the intake.');

  const prefs = preferenceSummary(parsePreferences(user.preferences_json));
  const { object, usage } = await runObject(llm.cover, {
    schema: questionSchema,
    system:
      'You are an expert job-search intake interviewer. From the candidate\'s CV and stated preferences, ask the most important, specific questions whose answers you NEED to (1) find the best-matched jobs and (2) write truthful, grounded applications without inventing anything. ' +
      'Prioritize critical nuances usually missing from a CV: work authorization / visa status, salary expectations, notice period, location & remote constraints, hard dealbreakers, the 2–3 most impressive quantified achievements, why they want this type of role, unique strengths, and anything you must NOT claim about them. ' +
      'Ask ONLY what is not already clear from the CV. Keep it to 6–10 crisp, answerable questions. For each, give the question, why it matters, and its category (fact | preference | constraint | answer).',
    prompt: `CV:\n${user.cv_text || '(empty — they have not added a CV yet)'}\n\nStated preferences:\n${prefs}`,
    tags: ['intake'],
  });
  await recordCost({ runId: 'adhoc-onboarding', node: 'INTAKE_QUESTIONS', model: llm.cover.model, usage });
  return object;
}

export async function extractSearchStrategy(user: User, desiredJobAnswer: string) {
  const llm = await resolveLlmForUser(user);
  if (!llm) return;

  const schema = z.object({
    queries: z.array(z.string()).describe('The best search terms to find this type of job on Platsbanken/LinkedIn (e.g. "Frontend", "Snickare", "Projektledare"). Max 3 terms.'),
  });

  const { object } = await runObject(llm.cover, {
    schema,
    system: 'You are an expert recruiter. Read the candidate\'s desired job description and extract 1-3 crisp, generic job titles (in Swedish) that would be perfect search queries for a job board.',
    prompt: `Candidate's desired job: "${desiredJobAnswer}"`,
    tags: ['strategy'],
  });

  if (object.queries.length > 0) {
    const prefs = user.preferences_json ? JSON.parse(user.preferences_json) : { queries: [] };
    prefs.queries = object.queries;
    
    // We import prisma here to avoid circular dependencies if any
    const { prisma } = await import('./db');
    await prisma.user.update({
      where: { id: user.id },
      data: { preferences_json: JSON.stringify(prefs) }
    });
  }
}
