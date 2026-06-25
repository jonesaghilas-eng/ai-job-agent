import { z } from 'zod';
import type { User, Job } from '@prisma/client';
import { runObject, runText } from './ai';
import { resolveLlmForUser } from './ai-tasks';
import { selectRelevant, ProfileKind } from './profile';
import { recordCost } from './budget';

/**
 * Document tools — résumé builder, ATS scanner, translator.
 *
 * All three reuse the universal AI engine + the profile graph. Everything is
 * grounded in the candidate's real experience (never invented). On-demand /
 * user-initiated; cost tracked under an adhoc bucket so the daily budget still
 * accounts for it.
 */

const resumeSchema = z.object({
  name: z.string(),
  headline: z.string().describe('Short professional headline tailored to the target'),
  location: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  links: z.array(z.string()),
  summary: z.string(),
  experience: z.array(
    z.object({
      role: z.string(),
      company: z.string(),
      period: z.string(),
      bullets: z.array(z.string()).describe('Achievement-focused, ATS-friendly, grounded in real experience'),
    }),
  ),
  skills: z.array(z.string()),
  education: z.array(z.object({ school: z.string(), detail: z.string(), period: z.string() })),
});
export type ResumeDoc = z.infer<typeof resumeSchema>;

export async function buildResume(user: User, job: Job | null): Promise<ResumeDoc> {
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('No active API key — add one in Settings to build a résumé.');

  const jobText = job ? `${job.title} ${job.company} ${job.description}` : '';
  const relevant = job
    ? await selectRelevant({ userId: user.id, jobText, kind: ProfileKind.EXPERIENCE, limit: 10 })
    : [];
  const focus = relevant.map((r) => `- ${(r.node.value as { text?: string })?.text ?? ''}`).join('\n');

  const { object, usage } = await runObject(llm.cover, {
    schema: resumeSchema,
    system:
      'You are an expert résumé writer. Produce a clean, ATS-friendly résumé from the candidate\'s real experience — never invent roles, employers, dates, or achievements. Use strong, quantified, achievement-oriented bullets.' +
      (job ? ' Tailor emphasis and keywords to the target role without fabricating anything.' : ''),
    prompt:
      (job ? `Target role:\n${job.title} @ ${job.company}\n${job.description}\n\nMost relevant experience:\n${focus}\n\n` : '') +
      `Candidate CV / profile:\n${user.cv_text}`,
    tags: ['resume_build'],
  });
  await recordCost({ runId: 'adhoc-resume', node: 'RESUME_BUILD', model: llm.cover.model, usage });
  return object;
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

  const { object, usage } = await runObject(llm.score, {
    schema: scanSchema,
    system:
      'You are an ATS screening simulator. Compare the CV to the job, score the match 0–100, list present vs missing important keywords, and give concrete honest improvement suggestions. Never suggest fabricating experience.',
    prompt: `Job: ${job.title} @ ${job.company}\n${job.description}\n\nCV:\n${user.cv_text}`,
    tags: ['resume_scan'],
  });
  await recordCost({ runId: 'adhoc-resume', node: 'RESUME_SCAN', model: llm.score.model, usage });
  return object;
}

export async function translateResume(user: User, text: string, language: string): Promise<string> {
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('No active API key — add one in Settings to translate.');

  const { text: out, usage } = await runText(llm.cover, {
    system:
      `Translate the résumé/cover-letter text into ${language}. Preserve structure, formatting, and professional tone. Do not add, remove, or invent content. Return only the translation.`,
    prompt: text,
    tags: ['resume_translate'],
  });
  await recordCost({ runId: 'adhoc-resume', node: 'RESUME_TRANSLATE', model: llm.cover.model, usage });
  return out;
}
