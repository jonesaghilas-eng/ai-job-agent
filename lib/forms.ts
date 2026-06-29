import { z } from 'zod';
import type { User, Job } from '@prisma/client';
import { runObject } from './ai';
import { resolveLlmForUser } from './ai-tasks';
import { selectRelevant, ProfileKind } from './profile';
import { recordCost } from './budget';

/**
 * AI form-field mapping for the browser worker.
 *
 * The Railway worker extracts the raw fields off an application page and sends
 * them here; we map each to an answer grounded in the candidate's profile graph
 * + CV + the job. Keys and CV stay server-side — the worker only gets back
 * {name → value}. Unknown/uncertain fields are returned with an empty value so
 * the human fills them at the commit step.
 */

export interface FormField {
  name: string; // selector or field name the worker can target
  label?: string;
  type?: string; // text | textarea | select | radio | checkbox | email | tel | ...
  options?: string[]; // for select/radio
}

const answerSchema = z.object({
  answers: z.array(
    z.object({
      name: z.string(),
      value: z.string().describe('The answer; "" if unknown or it needs a human'),
      confident: z.boolean(),
    }),
  ),
});
export type FormAnswers = z.infer<typeof answerSchema>;

export async function mapFormFields(user: User, job: Job, fields: FormField[]): Promise<FormAnswers> {
  const llm = await resolveLlmForUser(user);
  if (!llm) throw new Error('No active API key — add one in Settings.');

  const relevant = await selectRelevant({
    userId: user.id,
    jobText: `${job.title} ${job.company} ${job.description}`,
    kind: ProfileKind.EXPERIENCE,
    limit: 8,
  });
  const profile = relevant.map((r) => `- ${(r.node.value as { text?: string })?.text ?? ''}`).join('\n');

  const { object, usage } = await runObject(llm.cover, {
    schema: answerSchema,
    system:
      'You fill job application forms from the candidate\'s real data. For each field, return the best answer grounded ONLY in the provided CV/profile — never invent. If a field asks something not supported by the data (salary, eligibility, custom screening you cannot infer), return an empty value and confident=false so a human completes it. Match select/radio answers to the given options exactly.',
    prompt:
      `Job: ${job.title} @ ${job.company}\n${job.description}\n\n` +
      `Candidate contact — name: ${user.name || '(unknown)'}, email: ${user.email || '(unknown)'}\n\n` +
      `Candidate profile:\n${profile || user.cv_text}\n\nCV:\n${user.cv_text}\n\n` +
      `Form fields (JSON):\n${JSON.stringify(fields)}`,
    tags: ['form_map'],
  });
  await recordCost({ runId: 'adhoc-worker', node: 'FORM_MAP', model: llm.cover.model, usage });

  // Deterministic backfill for email — never let the model leave it blank or guess.
  // Prefer the CONNECTED Gmail so the employer's confirmation lands in the inbox
  // the user actually watches; fall back to the account email.
  const contactEmail = user.gmail_email || user.email;
  if (contactEmail) {
    const byName = new Map(object.answers.map((a) => [a.name, a]));
    for (const f of fields) {
      if (f.type === 'email' || /e-?post|email/i.test(f.label ?? '')) {
        const a = byName.get(f.name);
        if (!a) object.answers.push({ name: f.name, value: contactEmail, confident: true });
        else if (!a.value) { a.value = contactEmail; a.confident = true; }
      }
    }
  }
  return object;
}
