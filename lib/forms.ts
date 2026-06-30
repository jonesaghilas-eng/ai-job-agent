import { z } from 'zod';
import type { User, Job } from '@prisma/client';
import { runObject } from './ai';
import { resolveLlmForUser } from './ai-tasks';
import { selectRelevant, ProfileKind } from './profile';
import { recordCost } from './budget';
import { parsePreferences } from './preferences';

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
  required?: boolean;
}

const answerSchema = z.object({
  answers: z.array(
    z.object({
      name: z.string(),
      value: z.string().describe('The answer; "" if unknown or it needs a human'),
      confident: z.boolean(),
      reason: z.string().optional().describe('Short reason when value is empty or uncertain'),
    }),
  ),
});
export type FormAnswers = z.infer<typeof answerSchema>;

function includesAny(haystack: string, needles: RegExp[]): boolean {
  return needles.some((needle) => needle.test(haystack));
}

function deterministicFormAnswers(user: User, fields: FormField[], failureReason?: string): FormAnswers {
  const fullName = (user.name ?? '').trim();
  const nameParts = fullName.split(/\s+/).filter(Boolean);
  const firstName = nameParts[0] ?? '';
  const lastName = nameParts.slice(1).join(' ');
  const prefs = parsePreferences(user.preferences_json);
  const contactEmail = prefs.apply_account_email || user.gmail_email || user.email || '';
  const phone = user.cv_text.match(/(?:\+46|0046|0)\s?(?:\d[\s-]?){7,12}\d/)?.[0]?.replace(/\s+/g, ' ').trim() ?? '';
  const links = user.cv_text.match(/https?:\/\/[^\s)]+/gi) ?? [];
  const linkedin = links.find((link) => /linkedin/i.test(link)) ?? '';

  return {
    answers: fields.map((field) => {
      const label = `${field.label ?? ''} ${field.name ?? ''}`.toLowerCase();
      const type = (field.type ?? '').toLowerCase();
      const baseReason = failureReason ?? 'needs_human';

      if (contactEmail && (type === 'email' || includesAny(label, [/e-?post/i, /e-?mail/i, /email/i, /mailadress/i]))) {
        return { name: field.name, value: contactEmail, confident: true, reason: 'contact_email' };
      }

      if (phone && (type === 'tel' || includesAny(label, [/telefon/i, /phone/i, /mobile/i, /mobil/i]))) {
        return { name: field.name, value: phone, confident: true, reason: 'cv_phone' };
      }

      if (linkedin && includesAny(label, [/linkedin/i])) {
        return { name: field.name, value: linkedin, confident: true, reason: 'cv_linkedin' };
      }

      if (firstName && includesAny(label, [/förnamn/i, /first\s*name/i, /given\s*name/i])) {
        return { name: field.name, value: firstName, confident: true, reason: 'profile_name' };
      }

      if (lastName && includesAny(label, [/efternamn/i, /last\s*name/i, /surname/i, /family\s*name/i])) {
        return { name: field.name, value: lastName, confident: true, reason: 'profile_name' };
      }

      if (
        fullName &&
        includesAny(label, [/namn/i, /\bname\b/i, /full\s*name/i, /fullständigt\s*namn/i]) &&
        !includesAny(label, [/förnamn/i, /efternamn/i, /first/i, /last/i, /surname/i])
      ) {
        return { name: field.name, value: fullName, confident: true, reason: 'profile_name' };
      }

      return { name: field.name, value: '', confident: false, reason: baseReason };
    }),
  };
}

function mergeDeterministicAnswers(aiAnswers: FormAnswers, deterministic: FormAnswers): FormAnswers {
  const byName = new Map(aiAnswers.answers.map((answer) => [answer.name, answer]));
  for (const fallback of deterministic.answers) {
    const existing = byName.get(fallback.name);
    if (!existing) {
      aiAnswers.answers.push(fallback);
      continue;
    }
    if (!existing.value && fallback.value) {
      existing.value = fallback.value;
      existing.confident = true;
      existing.reason = fallback.reason;
    }
  }
  return aiAnswers;
}

export async function mapFormFields(
  user: User,
  job: Job,
  fields: FormField[],
  pageContext?: { provider?: string; url?: string; step?: number },
): Promise<FormAnswers> {
  const llm = await resolveLlmForUser(user);
  const deterministic = deterministicFormAnswers(user, fields);
  const prefs = parsePreferences(user.preferences_json);
  const contactEmail = prefs.apply_account_email || user.gmail_email || user.email || '(unknown)';
  if (!llm) return deterministicFormAnswers(user, fields, 'no_active_api_key');

  const relevant = await selectRelevant({
    userId: user.id,
    jobText: `${job.title} ${job.company} ${job.description}`,
    kind: ProfileKind.EXPERIENCE,
    limit: 8,
  });
  const profile = relevant.map((r) => `- ${(r.node.value as { text?: string })?.text ?? ''}`).join('\n');

  // Form mapping is a high-volume structured task. Use the fast/default model
  // (e.g. DeepSeek V3) instead of the premium/reasoning lane; unknown answers are
  // parked as waitpoints rather than guessed.
  try {
    const { object, usage } = await runObject(llm.score, {
      schema: answerSchema,
      system:
        'You fill job application forms from the candidate\'s real data. For each field, return the best answer grounded ONLY in the provided CV/profile/contact data — never invent. If a field asks something not supported by the data (salary, work authorization, availability, demographic data, custom screening you cannot infer), return an empty value, confident=false, and a short reason so a human completes it. Match select/radio answers to the given options exactly. For checkboxes, answer only when the label clearly describes a true consent/acknowledgement or a fact present in the data.',
      prompt:
        `Job: ${job.title} @ ${job.company}\n${job.description}\n\n` +
        `Application page context: ${JSON.stringify(pageContext ?? {})}\n\n` +
        `Candidate contact — name: ${user.name || '(unknown)'}, email: ${contactEmail}\n\n` +
        `Candidate profile:\n${profile || user.cv_text}\n\nCV:\n${user.cv_text}\n\n` +
        `Form fields (JSON):\n${JSON.stringify(fields)}`,
      tags: ['form_map'],
    });
    await recordCost({ runId: 'adhoc-worker', node: 'FORM_MAP', model: llm.score.model, usage });
    return mergeDeterministicAnswers(object, deterministic);
  } catch (error) {
    console.warn('form_map structured output failed; using deterministic fallback:', error instanceof Error ? error.message : error);
    return deterministicFormAnswers(user, fields, 'ai_mapping_failed');
  }
}
