import { z } from 'zod';
import type { User, Job } from '@prisma/client';
import { runObject } from './ai';
import { resolveLlmForUser } from './ai-tasks';
import { selectRelevant, ProfileKind } from './profile';
import { recordCost } from './budget';

/**
 * Interview preparation — the "after submit" half of the funnel (the thing
 * AIApply's Interview Practice covers and we had nothing for).
 *
 * Given a job and the candidate's profile graph, generate likely interview
 * questions with STAR-style suggested answers grounded in the candidate's REAL
 * experience (never invented), plus themes to prepare and smart questions to ask
 * back. On-demand, user-initiated — no run context, so cost is tracked under an
 * adhoc bucket so the daily budget still accounts for it.
 */

const prepSchema = z.object({
  questions: z
    .array(
      z.object({
        question: z.string(),
        rationale: z.string().describe('Why this is likely asked for THIS role'),
        suggested_answer: z
          .string()
          .describe('A concise STAR-style answer grounded in the real CV/profile — never invented'),
      }),
    )
    .min(5),
  themes: z.array(z.string()).describe('Topics the candidate should prepare'),
  questions_to_ask: z.array(z.string()).describe('Sharp questions for the candidate to ask the interviewer'),
});

export type InterviewPrep = z.infer<typeof prepSchema>;

export async function generateInterviewPrep(user: User, job: Job): Promise<InterviewPrep> {
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('No active API key — add one in Settings to generate interview prep.');

  const relevant = await selectRelevant({
    userId: user.id,
    jobText: `${job.title} ${job.company} ${job.description}`,
    kind: ProfileKind.EXPERIENCE,
    limit: 8,
  });
  const profileContext = relevant.map((r) => `- ${(r.node.value as { text?: string })?.text ?? ''}`).join('\n');

  const { object, usage } = await runObject(llm.cover, {
    schema: prepSchema,
    system:
      'You are an expert interview coach. From the job ad and the candidate\'s real experience, anticipate the interview: produce the most likely questions with concise STAR-style suggested answers grounded ONLY in the candidate\'s actual experience (never invent), the themes to prepare, and sharp questions for the candidate to ask. Be specific to this role and company.',
    prompt:
      `Job: ${job.title} @ ${job.company}\nLocation: ${job.location ?? 'n/a'}\n\n` +
      `Job description:\n${job.description}\n\n` +
      `Candidate's most relevant experience:\n${profileContext || user.cv_text}\n\n` +
      `Full CV (fallback context):\n${user.cv_text}`,
    tags: ['interview_prep'],
  });

  await recordCost({ runId: 'adhoc-interview', node: 'INTERVIEW_PREP', model: llm.cover.model, usage });
  return object;
}
