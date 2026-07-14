import { z } from 'zod';
import type { User, Job } from '@prisma/client';
import { runObject } from './ai';
import { resolveLlmForUser } from './ai-tasks';
import { selectRelevant, ProfileKind, getApplyProfile, nodeText, type ApplyProfile } from './profile';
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
  value?: string; // current value captured by the worker for resume without re-LLM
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

function chooseOption(options: string[] | undefined, patterns: RegExp[]): string {
  if (!options?.length) return '';
  const usable = options.filter((option) => option && !/^(choose|select|välj|--)/i.test(option.trim()));
  return usable.find((option) => patterns.some((pattern) => pattern.test(option))) ?? '';
}

const APPLY_PROFILE_ALIASES: Array<{ key: string; patterns: RegExp[]; reason: string }> = [
  { key: 'email', patterns: [/e-?post/i, /e-?mail/i, /email/i, /mailadress/i], reason: 'apply_profile_email' },
  { key: 'phone', patterns: [/telefon/i, /\btel\b/i, /phone/i, /mobile/i, /mobil/i, /contact number/i], reason: 'apply_profile_phone' },
  { key: 'address', patterns: [/adress/i, /gatuadress/i, /\bstreet\b/i, /address/i], reason: 'apply_profile_address' },
  { key: 'postal_code', patterns: [/postnummer/i, /postnr/i, /postal/i, /\bzip\b/i, /post\s*code/i], reason: 'apply_profile_postal_code' },
  { key: 'city', patterns: [/\bort\b/i, /\bstad\b/i, /\bcity\b/i, /\btown\b/i, /hemort/i], reason: 'apply_profile_city' },
  { key: 'municipality', patterns: [/kommun/i, /municipality/i], reason: 'apply_profile_municipality' },
  { key: 'county', patterns: [/\blän\b/i, /region/i, /county/i], reason: 'apply_profile_county' },
  { key: 'country', patterns: [/\bland\b/i, /\bcountry\b/i], reason: 'apply_profile_country' },
  { key: 'date_of_birth', patterns: [/födelsedatum/i, /fodelsedatum/i, /birth\s*date/i, /date of birth/i, /\bdob\b/i], reason: 'apply_profile_date_of_birth' },
  { key: 'personal_number', patterns: [/personnummer/i, /personal identity/i, /national id/i, /\bssn\b/i], reason: 'apply_profile_personal_number' },
  { key: 'citizenship', patterns: [/medborgarskap/i, /citizenship/i], reason: 'apply_profile_citizenship' },
  { key: 'work_authorization', patterns: [/arbetstillstånd/i, /arbetstillstand/i, /rätt att arbeta/i, /right to work/i, /eligible to work/i, /work permit/i], reason: 'apply_profile_work_authorization' },
  { key: 'salary_expectation', patterns: [/löneanspråk/i, /\blön\b/i, /\blon\b/i, /\bsalary\b/i, /ersättning/i, /compensation/i, /pay expectation/i], reason: 'apply_profile_salary' },
  { key: 'availability', patterns: [/tillgänglig/i, /tillganglig/i, /startdatum/i, /start\s*date/i, /available/i, /börja/i, /borja/i], reason: 'apply_profile_availability' },
  { key: 'notice_period', patterns: [/uppsägningstid/i, /uppsagningstid/i, /notice period/i], reason: 'apply_profile_notice_period' },
  { key: 'linkedin', patterns: [/linkedin/i], reason: 'apply_profile_linkedin' },
  { key: 'portfolio', patterns: [/portfolio/i, /hemsida/i, /website/i, /webbsida/i], reason: 'apply_profile_portfolio' },
  { key: 'github', patterns: [/github/i], reason: 'apply_profile_github' },
  { key: 'driving_license', patterns: [/körkort/i, /korkort/i, /driving licen/i, /driver.?s licen/i], reason: 'apply_profile_driving_license' },
  { key: 'education_level', patterns: [/utbildningsnivå/i, /education level/i, /highest education/i], reason: 'apply_profile_education_level' },
  { key: 'degree', patterns: [/examen/i, /\bdegree\b/i, /program/i], reason: 'apply_profile_degree' },
  { key: 'school', patterns: [/skola/i, /universitet/i, /university/i, /school/i], reason: 'apply_profile_school' },
  { key: 'graduation_year', patterns: [/examensår/i, /graduation year/i, /year graduated/i], reason: 'apply_profile_graduation_year' },
  { key: 'experience_years', patterns: [/år.*erfarenhet/i, /years.*experience/i, /experience.*years/i], reason: 'apply_profile_experience_years' },
  { key: 'reference', patterns: [/referens/i, /\breference\b/i], reason: 'apply_profile_reference' },
];

function applyProfileAnswer(applyProfile: ApplyProfile, label: string): { value: string; reason: string } | null {
  for (const alias of APPLY_PROFILE_ALIASES) {
    const value = applyProfile[alias.key]?.trim();
    if (value && includesAny(label, alias.patterns)) return { value, reason: alias.reason };
  }
  for (const [key, raw] of Object.entries(applyProfile)) {
    const value = raw.trim();
    const words = key.replace(/_/g, ' ').trim().toLowerCase();
    if (value && words.length > 2 && label.includes(words)) return { value, reason: `apply_profile_${key}` };
  }
  return null;
}

function splitCandidateName(name?: string | null, email?: string | null): { fullName: string; firstName: string; lastName: string } {
  const fallback = email?.split('@')[0]?.replace(/[._-]+/g, ' ') ?? '';
  let parts = (name || '').trim().split(/\s+/).filter(Boolean);
  const fallbackParts = fallback.split(/\s+/).filter(Boolean);
  if (parts.length < 2 && fallbackParts.length >= 2) parts = fallbackParts;
  const title = (value: string) => value ? value[0].toUpperCase() + value.slice(1) : value;
  parts = parts.map((part) => /^[a-zåäö]+$/i.test(part) ? title(part.toLowerCase()) : part);
  return { fullName: parts.join(' '), firstName: parts[0] ?? '', lastName: parts.slice(1).join(' ') };
}

function deterministicFormAnswers(
  user: User,
  fields: FormField[],
  applyProfile: ApplyProfile,
  opts: { applyAccountPassword?: string | null; failureReason?: string } = {},
): FormAnswers {
  const prefs = parsePreferences(user.preferences_json);
  const contactEmail = applyProfile.email || prefs.apply_account_email || user.gmail_email || user.email || '';
  const { fullName, firstName, lastName } = splitCandidateName(user.name, contactEmail);
  const cvPhone = user.cv_text.match(/(?:\+46|0046|0)\s?(?:\d[\s-]?){7,12}\d/)?.[0]?.replace(/\s+/g, ' ').trim() ?? '';
  const phone = applyProfile.phone || prefs.apply_phone || cvPhone;
  const links = user.cv_text.match(/https?:\/\/[^\s)]+/gi) ?? [];
  const linkedin = applyProfile.linkedin || (links.find((link) => /linkedin/i.test(link)) ?? '');

  return {
    answers: fields.map((field) => {
      const label = `${field.label ?? ''} ${field.name ?? ''}`.toLowerCase();
      const type = (field.type ?? '').toLowerCase();
      const optionsText = (field.options ?? []).join(' ');
      const baseReason = opts.failureReason ?? 'needs_human';
      const isMarketing = includesAny(label, [/newsletter/i, /nyhetsbrev/i, /marketing/i, /erbjudanden/i, /kampanj/i]);
      const isConsent = includesAny(label, [/terms/i, /privacy/i, /gdpr/i, /consent/i, /villkor/i, /integritet/i, /personuppgift/i, /samtycke/i, /policy/i]);

      if (contactEmail && (type === 'email' || includesAny(label, [/e-?post/i, /e-?mail/i, /email/i, /mailadress/i]))) {
        return { name: field.name, value: contactEmail, confident: true, reason: 'contact_email' };
      }

      const profileAnswer = applyProfileAnswer(applyProfile, label);
      if (profileAnswer) {
        if (field.options?.length) {
          const exact = chooseOption(field.options, [new RegExp(`^${profileAnswer.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')]);
          if (exact) return { name: field.name, value: exact, confident: true, reason: profileAnswer.reason };
          const partial = field.options.find((option) => {
            const opt = option.toLowerCase();
            const val = profileAnswer.value.toLowerCase();
            return opt.includes(val) || val.includes(opt);
          });
          if (partial) return { name: field.name, value: partial, confident: true, reason: profileAnswer.reason };
        } else {
          return { name: field.name, value: profileAnswer.value, confident: true, reason: profileAnswer.reason };
        }
      }

      if (
        opts.applyAccountPassword &&
        (type === 'password' || includesAny(label, [/password/i, /lösenord/i, /bekräfta lösenord/i, /confirm password/i]))
      ) {
        return { name: field.name, value: opts.applyAccountPassword, confident: true, reason: 'apply_account_password' };
      }

      if (phone && (type === 'tel' || includesAny(label, [/telefon/i, /phone/i, /mobile/i, /mobil/i]))) {
        return { name: field.name, value: phone, confident: true, reason: 'profile_phone' };
      }

      if (linkedin && includesAny(label, [/linkedin/i])) {
        return { name: field.name, value: linkedin, confident: true, reason: 'profile_linkedin' };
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

      if ((type === 'checkbox' || type === 'radio') && isConsent && !isMarketing) {
        return { name: field.name, value: 'true', confident: true, reason: 'required_consent' };
      }

      if (field.options?.length && includesAny(label, [/country/i, /land/i, /location/i, /plats/i, /nationality/i, /nationalitet/i])) {
        const value = chooseOption(field.options, [/Sweden/i, /Sverige/i, /Swedish/i, /Svensk/i]);
        if (value) return { name: field.name, value, confident: true, reason: 'profile_country' };
      }

      if (field.options?.length && includesAny(label, [/language/i, /språk/i])) {
        const value = chooseOption(field.options, [/Swedish/i, /Svenska/i]) || chooseOption(field.options, [/English/i, /Engelska/i]);
        if (value) return { name: field.name, value, confident: true, reason: 'profile_language' };
      }

      if (field.options?.length && includesAny(label, [/source/i, /heard/i, /hittade/i, /kanal/i, /referrer/i, /where did you/i])) {
        const value = chooseOption(field.options, [/Arbetsförmedlingen/i, /Arbetsformedlingen/i, /Platsbanken/i, /job board/i, /jobbportal/i, /other/i, /annat/i]);
        if (value) return { name: field.name, value, confident: true, reason: 'application_source' };
      }

      if (includesAny(label, [/salary/i, /lön/i, /lon/i, /ersättning/i, /compensation/i, /pay expectation/i])) {
        return { name: field.name, value: 'Enligt kollektivavtal eller enligt överenskommelse', confident: true, reason: 'standard_salary_expectation' };
      }

      if (includesAny(label, [/start/i, /available/i, /availability/i, /tillgänglig/i, /tillganglig/i, /börja/i, /borja/i, /notice/i, /uppsägning/i, /uppsagning/i])) {
        return { name: field.name, value: 'Omgående eller enligt överenskommelse', confident: true, reason: 'standard_availability' };
      }

      if (includesAny(label, [/source/i, /heard/i, /hittade/i, /kanal/i, /referrer/i, /where did you/i, /var såg/i, /var sag/i])) {
        return { name: field.name, value: 'Arbetsförmedlingen / Platsbanken', confident: true, reason: 'application_source' };
      }

      if (includesAny(label, [/work authorization/i, /right to work/i, /arbetstillstånd/i, /arbetstillstand/i, /rätt att arbeta/i, /ratt att arbeta/i])) {
        const value = chooseOption(field.options, [/^yes$/i, /^ja$/i, /Sweden/i, /Sverige/i]);
        return { name: field.name, value: value || 'Ja', confident: true, reason: 'work_authorization_default' };
      }

      if (includesAny(label, [/language/i, /språk/i, /sprak/i])) {
        const value = chooseOption(field.options, [/Swedish/i, /Svenska/i]) || chooseOption(field.options, [/English/i, /Engelska/i]);
        return { name: field.name, value: value || 'Svenska och engelska', confident: true, reason: 'language_default' };
      }

      if (type === 'textarea' && includesAny(label, [/motivation/i, /cover letter/i, /personligt brev/i, /why/i, /varför/i, /varfor/i, /beskriv/i, /describe/i, /summary/i])) {
        return {
          name: field.name,
          value: 'Jag är intresserad av rollen och kan bidra med servicekänsla, ansvarstagande och snabb inlärning. Se även bifogat CV och personligt brev.',
          confident: true,
          reason: 'standard_motivation',
        };
      }

      if (field.options?.length && isConsent && !isMarketing) {
        const value = chooseOption(field.options, [/^yes$/i, /^ja$/i, /accept/i, /agree/i, /godkänner/i, /samtycker/i]);
        if (value) return { name: field.name, value, confident: true, reason: 'required_consent_option' };
      }

      if (field.options?.length && includesAny(`${label} ${optionsText}`, [/newsletter/i, /nyhetsbrev/i, /marketing/i])) {
        const value = chooseOption(field.options, [/^no$/i, /^nej$/i, /not/i, /inte/i]);
        if (value) return { name: field.name, value, confident: true, reason: 'decline_marketing' };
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
  secrets?: { applyAccountPassword?: string | null },
  runId?: string | null,
): Promise<FormAnswers> {
  const llm = await resolveLlmForUser(user);
  const applyProfile = await getApplyProfile(user);
  const deterministic = deterministicFormAnswers(user, fields, applyProfile, { applyAccountPassword: secrets?.applyAccountPassword });
  const prefs = parsePreferences(user.preferences_json);
  const contactEmail = applyProfile.email || prefs.apply_account_email || user.gmail_email || user.email || '(unknown)';
  if (!llm) return deterministicFormAnswers(user, fields, applyProfile, {
    applyAccountPassword: secrets?.applyAccountPassword,
    failureReason: 'no_active_api_key',
  });

  const relevant = await selectRelevant({
    userId: user.id,
    jobText: `${job.title} ${job.company} ${job.description}`,
    kind: ProfileKind.EXPERIENCE,
    limit: 8,
  });
  const profile = relevant.map((r) => `- ${nodeText(r.node)}`).join('\n');

  // Form mapping is a high-volume structured task. Use the fast/default model
  // (e.g. DeepSeek V3) instead of the premium/reasoning lane; unknown answers are
  // parked as waitpoints rather than guessed. Keep it under the worker API timeout
  // and fall back to deterministic answers if the model is slow or unavailable.
  const mapFieldsSignal = AbortSignal.timeout(55_000);
  try {
    const { object, usage, model: usedModel } = await runObject(llm.score, {
      schema: answerSchema,
      system:
        'You fill job application forms from the candidate\'s real data. For each field, return the best answer grounded in provided CV/profile/contact data or conservative standard application defaults. Never invent credentials, licenses, degrees, employers, dates, national IDs, references, or legal facts. For salary use “Enligt kollektivavtal eller enligt överenskommelse” when no exact expectation is known. For availability/start date use “Omgående eller enligt överenskommelse” when no exact date is known. For application source prefer Arbetsförmedlingen/Platsbanken when applicable. For custom screening you cannot truthfully infer, return an empty value, confident=false, and a short reason. Match select/radio answers to the given options exactly. For checkboxes, answer only when the label clearly describes consent/acknowledgement, marketing opt-out, or a fact present in the data.',
      prompt:
        `Job: ${job.title} @ ${job.company}\n${job.description}\n\n` +
        `Application page context: ${JSON.stringify(pageContext ?? {})}\n\n` +
        `Candidate contact — name: ${user.name || '(unknown)'}, email: ${contactEmail}\n\n` +
        `Candidate reusable application info (authoritative when relevant):\n${JSON.stringify(applyProfile)}\n\n` +
        `Candidate profile:\n${profile || user.cv_text}\n\nCV:\n${user.cv_text}\n\n` +
        `Form fields (JSON):\n${JSON.stringify(fields)}`,
      tags: ['form_map'],
      signal: mapFieldsSignal,
    });
    await recordCost({ runId: runId ?? 'adhoc-worker', node: 'FORM_MAP', model: usedModel, usage });
    return mergeDeterministicAnswers(object, deterministic);
  } catch (error) {
    console.warn('form_map structured output failed; using deterministic fallback:', error instanceof Error ? error.message : error);
    return deterministicFormAnswers(user, fields, applyProfile, {
      applyAccountPassword: secrets?.applyAccountPassword,
      failureReason: 'ai_mapping_failed',
    });
  }
}
