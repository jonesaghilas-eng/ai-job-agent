import type { User, Job } from '@prisma/client';
import { prisma } from './db';
import {
  canonicalFactKey,
  resolveVerifiedCandidateValue,
  syncCandidateMemory,
  verifiedCandidateSnapshot,
  type VerifiedCandidateReference,
  type VerifiedCandidateValue,
} from './profile-memory';
import {
  assertCurrentGroundedDocument,
  type DocumentProvenance,
} from './grounded-documents';
import { getAutonomyPolicy, canAcceptTerms } from './autonomy/policy';

/**
 * Host-side form mapping.
 *
 * CandidateFact/CandidateAnswer are the only reusable application truth. The
 * mapper is intentionally deterministic: models may help engines understand a
 * page, but they never receive candidate values and never manufacture an
 * answer. Missing facts are returned empty so the worker can create a
 * task-bound waitpoint before any DOM write.
 */

export interface FormField {
  name: string;
  label?: string;
  type?: string;
  options?: string[];
  required?: boolean;
  value?: string;
}

export interface GroundedFormAnswer {
  name: string;
  value: string;
  confident: boolean;
  reason?: string;
  sourceKind?:
    | VerifiedCandidateValue['sourceKind']
    | 'GROUNDED_DOCUMENT'
    | 'HOST_CREDENTIAL'
    | 'HOST_POLICY';
  sourceId?: string;
  canonicalKey?: string;
}

export type FormAnswers = { answers: GroundedFormAnswer[] };

function includesAny(haystack: string, needles: RegExp[]): boolean {
  return needles.some((needle) => needle.test(haystack));
}

function chooseMatchingOption(options: string[] | undefined, value: string): string {
  const wanted = value.trim().toLocaleLowerCase('sv-SE');
  if (!wanted || !options?.length) return '';
  const usable = options.filter((option) => option && !/^(choose|select|välj|--)/i.test(option.trim()));
  return usable.find((option) => option.trim().toLocaleLowerCase('sv-SE') === wanted)
    ?? usable.find((option) => {
      const candidate = option.trim().toLocaleLowerCase('sv-SE');
      return candidate.includes(wanted) || wanted.includes(candidate);
    })
    ?? '';
}

function splitName(value: string): { fullName: string; firstName: string; lastName: string } {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  return {
    fullName: parts.join(' '),
    firstName: parts[0] ?? '',
    lastName: parts.slice(1).join(' '),
  };
}

function answerFromReference(field: FormField, ref: VerifiedCandidateValue): GroundedFormAnswer {
  const value = field.options?.length ? chooseMatchingOption(field.options, ref.value) : ref.value;
  if (!value) {
    return {
      name: field.name,
      value: '',
      confident: false,
      reason: 'verified_value_does_not_match_available_options',
      sourceKind: ref.sourceKind,
      sourceId: ref.sourceId,
      canonicalKey: ref.canonicalKey,
    };
  }
  return {
    name: field.name,
    value,
    confident: true,
    reason: 'verified_candidate_value',
    sourceKind: ref.sourceKind,
    sourceId: ref.sourceId,
    canonicalKey: ref.canonicalKey,
  };
}

function exactFact(snapshot: VerifiedCandidateReference[], key: string): VerifiedCandidateReference | null {
  return snapshot.find((entry) =>
    entry.sourceKind === 'VERIFIED_FACT' && entry.canonicalKey === key,
  ) ?? null;
}

export function isSensitiveOrLegalField(field: FormField): boolean {
  const text = `${field.label ?? ''} ${field.name ?? ''}`.toLocaleLowerCase('sv-SE');
  return includesAny(text, [
    /personnummer|national id|social security|\bssn\b|passport|passnummer/,
    /date of birth|birth date|födelsedatum|fodelsedatum|\bage\b|ålder|alder|over 18|över 18/,
    /work authorization|right to work|work permit|arbetstillstånd|arbetstillstand|rätt att arbeta|ratt att arbeta/,
    /background check|criminal record|bakgrundskontroll|belastningsregister/,
    /salary|compensation|pay expectation|löneanspråk|\blön\b|\blon\b/,
    /availability|start date|notice period|tillgänglig|tillganglig|börja|borja|uppsägningstid|uppsagningstid/,
    /language|språk|sprak/,
    /citizenship|nationality|medborgarskap/,
    /gender|sex|\bkön\b|\bkon\b|ethnicity|race|etnicitet|disability|funktionsnedsättning|funktionsnedsattning|veteran/,
    /certify|attest|declare|juridiskt intyg|legal attestation/,
  ]);
}

export async function mapVerifiedFormAnswers(args: {
  userId: string;
  fields: FormField[];
  applyAccountPassword?: string | null;
  groundedCoverLetter?: { id: string; text: string } | null;
  termsConsented?: boolean;
}): Promise<FormAnswers> {
  const snapshot = await verifiedCandidateSnapshot(args.userId);
  const name = exactFact(snapshot, 'name');
  const names = splitName(name?.value ?? '');

  const answers = await Promise.all(args.fields.map(async (field): Promise<GroundedFormAnswer> => {
    const label = `${field.label ?? ''} ${field.name ?? ''}`.trim();
    const lower = label.toLocaleLowerCase('sv-SE');
    const type = (field.type ?? '').toLowerCase();
    const empty = (reason: string): GroundedFormAnswer => ({
      name: field.name,
      value: '',
      confident: false,
      reason,
    });

    // Marketing is never accepted. Returning false is a policy action, not a
    // factual assertion about the candidate.
    if (includesAny(lower, [/newsletter|nyhetsbrev|marketing|erbjudanden|kampanj/])) {
      return {
        name: field.name,
        value: 'false',
        confident: true,
        reason: 'decline_marketing',
        sourceKind: 'HOST_POLICY',
      };
    }

    // Terms/legal acceptance requires a separate versions-bound grant and is
    // therefore never inferred by the truth mapper, unless the user has already
    // consented to the current autonomy policy and the field is a plain consent
    // checkbox (not a free-text legal attestation).
    if (includesAny(lower, [/terms|privacy|gdpr|consent|villkor|integritet|personuppgift|samtycke|policy/])) {
      if (args.termsConsented && (type === 'checkbox' || type === 'custom_checkbox' || type === 'radio' || type === 'custom_radio')) {
        return {
          name: field.name,
          value: 'true',
          confident: true,
          reason: 'terms_consent_verified',
          sourceKind: 'HOST_POLICY',
          sourceId: args.userId,
          canonicalKey: 'terms_accept',
        };
      }
      return empty('terms_accept_grant_required');
    }

    if (
      args.applyAccountPassword &&
      (type === 'password' || includesAny(lower, [/password|lösenord|losenord/]))
    ) {
      return {
        name: field.name,
        value: args.applyAccountPassword,
        confident: true,
        reason: 'host_credential_ref',
        sourceKind: 'HOST_CREDENTIAL',
      };
    }

    if (
      args.groundedCoverLetter &&
      (type === 'textarea' || type === 'text') &&
      includesAny(lower, [
        /cover\s*letter/,
        /application\s*letter/,
        /motivation\s*letter/,
        /personligt\s*brev/,
        /ansökningsbrev|ansokningsbrev/,
        /motivationsbrev/,
      ])
    ) {
      return {
        name: field.name,
        value: args.groundedCoverLetter.text,
        confident: true,
        reason: 'current_grounded_cover_letter',
        sourceKind: 'GROUNDED_DOCUMENT',
        sourceId: args.groundedCoverLetter.id,
        canonicalKey: 'cover_letter',
      };
    }

    if (name && includesAny(lower, [/förnamn|fornamn|first\s*name|given\s*name/])) {
      return answerFromReference(field, { ...name, value: names.firstName });
    }
    if (name && includesAny(lower, [/efternamn|last\s*name|surname|family\s*name/])) {
      return answerFromReference(field, { ...name, value: names.lastName });
    }
    if (
      name &&
      includesAny(lower, [/full\s*name|fullständigt\s*namn|fullstandigt\s*namn|^namn\b|^name\b/]) &&
      !includesAny(lower, [/förnamn|fornamn|efternamn|first|last|surname|company|företag|foretag|organization|organisation|reference|referens|manager|chef|contact person|kontaktperson/])
    ) {
      return answerFromReference(field, { ...name, value: names.fullName });
    }

    if (includesAny(lower, [
      /reference|referens|manager|chef|supervisor|emergency|nödkontakt|nodkontakt/,
      /(company|employer|arbetsgivare|school|university|skola|universitet|organization|organisation)\s*(name|email|e-?mail|phone|contact|namn|epost|telefon|kontakt)/,
      /företagsnamn|foretagsnamn|organisationens namn/,
      /recruiter|rekryterare|contact person|kontaktperson/,
    ])) {
      return empty('verified_third_party_contact_fact_required');
    }

    const resolved = await resolveVerifiedCandidateValue(args.userId, label);
    if (resolved) return answerFromReference(field, resolved);

    const canonical = canonicalFactKey(label);
    return empty(
      isSensitiveOrLegalField(field)
        ? `verified_${canonical || 'sensitive'}_fact_required`
        : `verified_${canonical || 'candidate'}_answer_required`,
    );
  }));

  return { answers };
}

export async function mapFormFields(
  user: User,
  job: Job,
  fields: FormField[],
  pageContext?: { provider?: string; url?: string; step?: number },
  secrets?: { applyAccountPassword?: string | null },
  runId?: string | null,
): Promise<FormAnswers> {
  // Pull explicit local profile edits into CandidateFact first. CV/model
  // extraction remains unverified and therefore cannot enter the snapshot.
  await syncCandidateMemory(user);
  const latestApplication = await prisma.application.findFirst({
    where: { user_id: user.id, job_id: job.id },
    orderBy: { timestamp: 'desc' },
    select: { id: true, cover_letter: true, critique_json: true },
  });
  let groundedCoverLetter: { id: string; text: string } | null = null;
  if (latestApplication?.cover_letter && latestApplication.critique_json) {
    try {
      const audit = JSON.parse(latestApplication.critique_json) as {
        provenance?: DocumentProvenance | null;
      };
      await assertCurrentGroundedDocument({
        user,
        job,
        text: latestApplication.cover_letter,
        provenance: audit.provenance,
        artifactType: 'COVER_LETTER',
      });
      groundedCoverLetter = {
        id: latestApplication.id,
        text: latestApplication.cover_letter,
      };
    } catch {
      // Manual/stale/ungrounded text is never copied into a browser form.
    }
  }
  void pageContext;
  void runId;
  const policy = getAutonomyPolicy(JSON.parse(user.preferences_json || '{}'));
  return mapVerifiedFormAnswers({
    userId: user.id,
    fields,
    applyAccountPassword: secrets?.applyAccountPassword,
    groundedCoverLetter,
    termsConsented: canAcceptTerms(policy),
  });
}
