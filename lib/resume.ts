import { z } from 'zod';
import type { User, Job } from '@prisma/client';
import { runObject } from './ai';
import { resolveLlmForUser } from './ai-tasks';
import { buildGroundedResume, type GroundedResumeDoc } from './grounded-documents';
import { externalModelCandidateSnapshot, syncCandidateMemory } from './profile-memory';

/**
 * Document tools — résumé builder, ATS scanner, translator.
 *
 * All three reuse the universal AI engine + the profile graph. Everything is
 * grounded in the candidate's real experience (never invented). On-demand /
 * user-initiated; cost tracked under an adhoc bucket so the daily budget still
 * accounts for it.
 */

export type ResumeDoc = GroundedResumeDoc;

export async function buildResume(user: User, job: Job | null): Promise<ResumeDoc> {
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('No active API key — add one in Settings to build a résumé.');

  return buildGroundedResume(user, job, llm.cover);
}

const scanSchema = z.object({
  ats_score: z.number().min(0).max(100).describe('How well the CV matches the job for ATS screening'),
  present_keywords: z.array(z.string()).describe('Important job keywords already in the CV'),
  missing_keywords: z.array(z.string()).describe('Important job keywords missing from the CV'),
  suggestions: z.array(z.string()).describe('Concrete, honest edits to improve the match (no fabrication)'),
});
export type ResumeScan = z.infer<typeof scanSchema>;

export async function scanResume(user: User, job: Job): Promise<ResumeScan> {
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('No active API key — add one in Settings to scan your résumé.');
  await syncCandidateMemory(user);
  const facts = await externalModelCandidateSnapshot(user.id);
  if (facts.length === 0) {
    throw new Error('Confirm profile facts before scanning. Raw CV text is never sent to an external model.');
  }

  const { object } = await runObject(llm.score, {
    schema: scanSchema,
    system:
      'You are an ATS screening simulator. Compare the CV to the job, score the match 0–100, list present vs missing important keywords, and give concrete honest improvement suggestions. Never suggest fabricating experience.',
    prompt:
      `Job: ${job.title} @ ${job.company}\n${job.description}\n\n` +
      `Verified candidate fact refs:\n${facts.map((fact) =>
        `[FACT ${fact.sourceId}] ${fact.canonicalKey}: ${fact.value}`,
      ).join('\n')}`,
    tags: ['resume_scan'],
    budget: { runId: 'adhoc-resume', node: 'RESUME_SCAN' },
  });
  return object;
}

export async function translateResume(user: User, text: string, language: string): Promise<string> {
  void user;
  void text;
  void language;
  throw new Error(
    'Free-text translation is disabled because ungrounded CV/letter text must never be sent externally. Generate a grounded document instead.',
  );
}
