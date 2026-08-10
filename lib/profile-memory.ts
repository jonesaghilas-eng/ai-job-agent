import crypto from 'node:crypto';
import { Prisma, type User } from '@prisma/client';
import { prisma } from '@/lib/db';
import { parsePreferences } from '@/lib/preferences';
import { DATA_LIMITS, DataLimitError, assertJsonLimit, boundedAliases } from '@/lib/data-limits';

const ALIASES: Record<string, string[]> = {
  name: ['namn', 'fullstandigt namn', 'full name', 'candidate name'],
  email: ['e post', 'epost', 'e mail', 'email address', 'mailadress'],
  phone: ['telefon', 'telefonnummer', 'mobil', 'mobilnummer', 'phone number', 'mobile'],
  address: ['adress', 'gatuadress', 'street address', 'home address'],
  city: ['stad', 'ort', 'bostadsort', 'city', 'where do you live', 'var bor du'],
  postal_code: ['postnummer', 'zip', 'zip code', 'postal code'],
  country: ['land', 'country', 'bosattningsland'],
  date_of_birth: ['fodelsedatum', 'birth date', 'date of birth'],
  personal_number: ['personnummer', 'swedish personal number', 'national id'],
  citizenship: ['medborgarskap', 'nationality', 'citizenship'],
  work_authorization: ['arbetstillstand', 'ratt att arbeta', 'work permit', 'work authorization', 'eligible to work'],
  availability: ['tillganglig', 'nar kan du borja', 'start date', 'availability'],
  notice_period: ['uppsagningstid', 'notice period'],
  salary_expectation: ['loneansprak', 'lon', 'salary expectation', 'expected salary'],
  driving_license: ['korkort', 'drivers license', 'driving licence'],
  linkedin: ['linkedin profil', 'linkedin url'],
  portfolio: ['portfolio', 'arbetsprover'],
  website: ['webbplats', 'website', 'personal site'],
  school: ['skola', 'universitet', 'school', 'university'],
  degree: ['examen', 'utbildning', 'degree', 'education'],
  graduation_year: ['examensar', 'graduation year'],
  employer: ['arbetsgivare', 'senaste arbetsgivare', 'employer'],
  role: ['yrkesroll', 'nuvarande roll', 'job title', 'current role'],
  experience_years: ['ars erfarenhet', 'years of experience', 'experience years', 'years'],
  work_description: ['description', 'work description', 'job description'],
  skills: ['kompetenser', 'fardigheter', 'skills'],
  languages: ['sprak', 'languages'],
  age: ['alder', 'ålder', 'age', 'over 18', 'över 18', 'myndig'],
  background_check: ['bakgrundskontroll', 'background check', 'criminal record check'],
  gender: ['kon', 'kön', 'gender', 'sex'],
  ethnicity: ['etnicitet', 'ethnicity', 'race'],
  disability: ['funktionsnedsattning', 'funktionsnedsättning', 'disability'],
  veteran_status: ['veteranstatus', 'veteran status'],
  legal_attestation: ['juridiskt intyg', 'legal attestation', 'certify that', 'declare that'],
};

function normalize(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const aliasToKey = new Map<string, string>();
for (const [key, aliases] of Object.entries(ALIASES)) {
  aliasToKey.set(normalize(key), key);
  aliases.forEach((alias) => aliasToKey.set(normalize(alias), key));
}

export function canonicalFactKey(label: string): string {
  const raw = label.trim().toLowerCase();
  // Internal canonical keys must remain stable. Running identifiers such as
  // `education_<node-id>` through natural-language alias matching could
  // collapse them into the generic `degree` fact and destroy provenance.
  if (/^[a-z0-9]+(?:_[a-z0-9-]+)+$/.test(raw)) return raw.slice(0, 120);
  const clean = normalize(label);
  const exact = aliasToKey.get(clean);
  if (exact) return exact;
  const padded = ` ${clean} `;
  const containedAliases = [...aliasToKey.entries()]
    .filter(([alias]) => alias.length >= 3 && padded.includes(` ${alias} `))
    .sort(([left], [right]) => right.length - left.length);
  if (containedAliases[0]) {
    return containedAliases[0][1];
  }
  return clean.replace(/\s+/g, '_').slice(0, 120);
}

export function canonicalAnswerKey(question: string): string {
  return crypto.createHash('sha256').update(normalize(question)).digest('hex').slice(0, 24);
}

export function candidateTextValue(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of ['text', 'answer', 'value']) {
    if (typeof record[key] === 'string' && record[key].trim()) return record[key].trim();
  }
  return null;
}

function sensitivityFor(key: string): string {
  if (['personal_number', 'date_of_birth', 'age', 'gender', 'ethnicity', 'disability', 'veteran_status', 'legal_attestation'].includes(key)) return 'HIGH';
  if (['address', 'city', 'phone', 'salary_expectation', 'availability', 'notice_period', 'citizenship', 'work_authorization', 'background_check', 'languages'].includes(key)) return 'SENSITIVE';
  return 'NORMAL';
}

function effectiveVerified(source: string, requested: boolean | undefined): boolean {
  // Extraction/model/compiler output is always a proposal. A caller cannot
  // promote it merely by setting verified=true; confirmation must arrive via a
  // manual/profile/waitpoint path with its own source.
  if (/cv[_-]?import|extract|model|compiler|profile[_-]?proposal|ai[_-]?suggest/i.test(source)) return false;
  return requested === true;
}

type CandidateMemoryDb = Pick<
  Prisma.TransactionClient,
  'candidateFact' | 'candidateAnswer' | 'candidateFactRevision' | 'candidateAnswerRevision'
>;
type CandidateSyncDb = CandidateMemoryDb & Pick<Prisma.TransactionClient, 'profileNode'>;

function revisionJson(value: unknown): string {
  return JSON.stringify(value, (_key, current) => {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return current;
    return Object.fromEntries(Object.entries(current as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)));
  });
}

function revisionSignature(kind: 'fact' | 'answer', id: string, revision: number, payload: unknown): string {
  return crypto
    .createHash('sha256')
    .update(`${kind}:${id}:${revision}:${revisionJson(payload)}`)
    .digest('hex');
}

async function upsertCandidateFactWithRevision(args: {
  userId: string;
  key: string;
  value: unknown;
  aliases?: string[];
  source: string;
  verified?: boolean;
  confidence?: number;
  sensitivity?: string;
}, db: CandidateMemoryDb) {
  const key = canonicalFactKey(args.key);
  if (!key) throw new DataLimitError('candidate fact key is empty');
  const value = typeof args.value === 'string' ? { text: args.value.trim() } : args.value;
  assertJsonLimit(value, DATA_LIMITS.memoryJsonBytes, 'candidate fact value');
  const aliases = boundedAliases([...(ALIASES[key] ?? []), ...(args.aliases ?? [])]);
  const source = args.source.trim().slice(0, DATA_LIMITS.sourceChars);
  if (!source) throw new DataLimitError('candidate fact source is empty');
  const verified = effectiveVerified(args.source, args.verified);
  const protectedSensitivity = sensitivityFor(key);
  const sensitivity = protectedSensitivity === 'NORMAL'
    ? (args.sensitivity ?? 'NORMAL')
    : protectedSensitivity;
  const confidence = args.confidence ?? (verified ? 1 : 0.7);
  const existing = await db.candidateFact.findUnique({
    where: { user_id_key: { user_id: args.userId, key } },
  });
  if (existing?.verified && !verified) return existing;
  if (!existing) {
    const count = await db.candidateFact.count({ where: { user_id: args.userId } });
    if (count >= DATA_LIMITS.candidateFactsPerUser) {
      throw new DataLimitError('candidate fact limit reached');
    }
  }

  const fact = await db.candidateFact.upsert({
    where: { user_id_key: { user_id: args.userId, key } },
    update: {
      value: value as Prisma.InputJsonValue,
      aliases: aliases as Prisma.InputJsonValue,
      source,
      verified,
      confidence,
      sensitivity,
    },
    create: {
      user_id: args.userId,
      key,
      value: value as Prisma.InputJsonValue,
      aliases: aliases as Prisma.InputJsonValue,
      source,
      verified,
      confidence,
      sensitivity,
    },
  });

  const latest = await db.candidateFactRevision.findFirst({
    where: { user_id: args.userId, fact_id: fact.id },
    orderBy: { revision: 'desc' },
  });
  const status = verified ? 'VERIFIED' : 'PROPOSED';
  const comparable = { key, value, status, source, confidence, sensitivity };
  const latestComparable = latest && {
    key: latest.key,
    value: latest.value,
    status: latest.status,
    source: latest.source,
    confidence: latest.confidence,
    sensitivity: latest.sensitivity,
  };
  if (latestComparable && revisionJson(latestComparable) === revisionJson(comparable)) return fact;
  if ((latest?.revision ?? 0) >= DATA_LIMITS.revisionsPerMemoryItem) {
    throw new DataLimitError('candidate fact revision limit reached');
  }

  const now = new Date();
  if (latest && ['VERIFIED', 'PROPOSED'].includes(latest.status)) {
    await db.candidateFactRevision.update({
      where: { id: latest.id },
      data: { status: 'SUPERSEDED', valid_to: now },
    });
  }
  const revision = (latest?.revision ?? 0) + 1;
  await db.candidateFactRevision.create({
    data: {
      user_id: args.userId,
      fact_id: fact.id,
      revision,
      key,
      value: value as Prisma.InputJsonValue,
      status,
      source,
      confidence,
      sensitivity,
      signature: revisionSignature('fact', fact.id, revision, comparable),
      valid_from: now,
    },
  });
  return fact;
}

export async function upsertCandidateFact(args: {
  userId: string;
  key: string;
  value: unknown;
  aliases?: string[];
  source: string;
  verified?: boolean;
  confidence?: number;
  sensitivity?: string;
}, db?: CandidateMemoryDb) {
  if (db) return upsertCandidateFactWithRevision(args, db);
  return prisma.$transaction((tx) => upsertCandidateFactWithRevision(args, tx));
}

async function upsertCandidateAnswerWithRevision(args: {
  userId: string;
  question: string;
  answer: unknown;
  aliases?: string[];
  source: string;
  verified?: boolean;
  confidence?: number;
  sensitivity?: string;
}, db: CandidateMemoryDb) {
  const question = args.question.trim();
  if (!question) throw new DataLimitError('candidate answer question is empty');
  if (question.length > DATA_LIMITS.questionChars) throw new DataLimitError('candidate answer question is too long');
  const key = canonicalAnswerKey(question);
  const answer = typeof args.answer === 'string' ? { text: args.answer.trim() } : args.answer;
  assertJsonLimit(answer, DATA_LIMITS.memoryJsonBytes, 'candidate answer value');
  const aliases = boundedAliases(args.aliases ?? []);
  const source = args.source.trim().slice(0, DATA_LIMITS.sourceChars);
  if (!source) throw new DataLimitError('candidate answer source is empty');
  const verified = effectiveVerified(args.source, args.verified);
  const protectedSensitivity = sensitivityFor(canonicalFactKey(args.question));
  const sensitivity = protectedSensitivity === 'NORMAL'
    ? (args.sensitivity ?? 'NORMAL')
    : protectedSensitivity;
  const confidence = args.confidence ?? (verified ? 1 : 0.7);
  const existing = await db.candidateAnswer.findUnique({
    where: { user_id_key: { user_id: args.userId, key } },
  });
  if (existing?.verified && !verified) return existing;
  if (!existing) {
    const count = await db.candidateAnswer.count({ where: { user_id: args.userId } });
    if (count >= DATA_LIMITS.candidateAnswersPerUser) {
      throw new DataLimitError('candidate answer limit reached');
    }
  }

  const candidateAnswer = await db.candidateAnswer.upsert({
    where: { user_id_key: { user_id: args.userId, key } },
    update: {
      canonical_question: question,
      answer: answer as Prisma.InputJsonValue,
      aliases: aliases as Prisma.InputJsonValue,
      source,
      verified,
      confidence,
      sensitivity,
    },
    create: {
      user_id: args.userId,
      key,
      canonical_question: question,
      answer: answer as Prisma.InputJsonValue,
      aliases: aliases as Prisma.InputJsonValue,
      source,
      verified,
      confidence,
      sensitivity,
    },
  });
  const latest = await db.candidateAnswerRevision.findFirst({
    where: { user_id: args.userId, answer_id: candidateAnswer.id },
    orderBy: { revision: 'desc' },
  });
  const status = verified ? 'VERIFIED' : 'PROPOSED';
  const comparable = {
    key,
    canonicalQuestion: question,
    answer,
    status,
    source,
    confidence,
    sensitivity,
  };
  const latestComparable = latest && {
    key: latest.key,
    canonicalQuestion: latest.canonical_question,
    answer: latest.answer,
    status: latest.status,
    source: latest.source,
    confidence: latest.confidence,
    sensitivity: latest.sensitivity,
  };
  if (latestComparable && revisionJson(latestComparable) === revisionJson(comparable)) return candidateAnswer;
  if ((latest?.revision ?? 0) >= DATA_LIMITS.revisionsPerMemoryItem) {
    throw new DataLimitError('candidate answer revision limit reached');
  }

  const now = new Date();
  if (latest && ['VERIFIED', 'PROPOSED'].includes(latest.status)) {
    await db.candidateAnswerRevision.update({
      where: { id: latest.id },
      data: { status: 'SUPERSEDED', valid_to: now },
    });
  }
  const revision = (latest?.revision ?? 0) + 1;
  await db.candidateAnswerRevision.create({
    data: {
      user_id: args.userId,
      answer_id: candidateAnswer.id,
      revision,
      key,
      canonical_question: question,
      answer: answer as Prisma.InputJsonValue,
      status,
      source,
      confidence,
      sensitivity,
      signature: revisionSignature('answer', candidateAnswer.id, revision, comparable),
      valid_from: now,
    },
  });
  return candidateAnswer;
}

export async function upsertCandidateAnswer(args: {
  userId: string;
  question: string;
  answer: unknown;
  aliases?: string[];
  source: string;
  verified?: boolean;
  confidence?: number;
  sensitivity?: string;
}, db?: CandidateMemoryDb) {
  if (db) return upsertCandidateAnswerWithRevision(args, db);
  return prisma.$transaction((tx) => upsertCandidateAnswerWithRevision(args, tx));
}

async function revokeCandidateFactWithRevision(
  userId: string,
  factId: string,
  source: string,
  db: CandidateMemoryDb,
) {
  const fact = await db.candidateFact.findFirst({ where: { id: factId, user_id: userId } });
  if (!fact) return fact;

  const now = new Date();
  const latest = await db.candidateFactRevision.findFirst({
    where: { user_id: userId, fact_id: fact.id },
    orderBy: { revision: 'desc' },
  });
  if (latest && !latest.valid_to) {
    await db.candidateFactRevision.update({
      where: { id: latest.id },
      data: { status: 'SUPERSEDED', valid_to: now },
    });
  }
  const revision = (latest?.revision ?? 0) + 1;
  const comparable = {
    key: fact.key,
    value: fact.value,
    status: 'REVOKED',
    source,
    confidence: 0,
    sensitivity: fact.sensitivity,
  };
  await db.candidateFactRevision.create({
    data: {
      user_id: userId,
      fact_id: fact.id,
      revision,
      key: fact.key,
      value: fact.value === null ? Prisma.JsonNull : fact.value as Prisma.InputJsonValue,
      status: 'REVOKED',
      source,
      confidence: 0,
      sensitivity: fact.sensitivity,
      signature: revisionSignature('fact', fact.id, revision, comparable),
      valid_from: now,
      valid_to: now,
    },
  });
  return db.candidateFact.update({
    where: { id: fact.id },
    data: { verified: false, confidence: 0, source },
  });
}

export async function rejectCandidateFact(userId: string, key: string, source = 'user_rejected') {
  return prisma.$transaction(async (tx) => {
    const fact = await tx.candidateFact.findUnique({
      where: { user_id_key: { user_id: userId, key: canonicalFactKey(key) } },
    });
    if (!fact) return null;
    return revokeCandidateFactWithRevision(userId, fact.id, source, tx);
  });
}

async function revokeCandidateAnswerWithRevision(
  userId: string,
  answerId: string,
  source: string,
  db: CandidateMemoryDb,
) {
  const answer = await db.candidateAnswer.findFirst({ where: { id: answerId, user_id: userId } });
  if (!answer || !answer.verified) return answer;

  const now = new Date();
  const latest = await db.candidateAnswerRevision.findFirst({
    where: { user_id: userId, answer_id: answer.id },
    orderBy: { revision: 'desc' },
  });
  if (latest && !latest.valid_to) {
    await db.candidateAnswerRevision.update({
      where: { id: latest.id },
      data: { status: 'SUPERSEDED', valid_to: now },
    });
  }
  const revision = (latest?.revision ?? 0) + 1;
  const comparable = {
    key: answer.key,
    canonicalQuestion: answer.canonical_question,
    answer: answer.answer,
    status: 'REVOKED',
    source,
    confidence: 0,
    sensitivity: answer.sensitivity,
  };
  await db.candidateAnswerRevision.create({
    data: {
      user_id: userId,
      answer_id: answer.id,
      revision,
      key: answer.key,
      canonical_question: answer.canonical_question,
      answer: answer.answer === null ? Prisma.JsonNull : answer.answer as Prisma.InputJsonValue,
      status: 'REVOKED',
      source,
      confidence: 0,
      sensitivity: answer.sensitivity,
      signature: revisionSignature('answer', answer.id, revision, comparable),
      valid_from: now,
      valid_to: now,
    },
  });
  return db.candidateAnswer.update({
    where: { id: answer.id },
    data: { verified: false, confidence: 0, source },
  });
}

/** Converge legacy profile data into canonical memory without letting CV/model
 * extraction become application truth. Only explicit manual nodes and the
 * user's local identity become verified; legacy preference values are retained
 * as proposals that the user can confirm. */
async function syncCandidateMemoryWithDb(user: User, db: CandidateSyncDb) {
  const prefs = parsePreferences(user.preferences_json);
  const nodes = await db.profileNode.findMany({
    where: { user_id: user.id },
    orderBy: { updated_at: 'desc' },
  });
  const facts = new Map<string, { value: string; source: string; verified: boolean }>();
  const add = (key: string, value: unknown, source: string, verified: boolean) => {
    const text = candidateTextValue(value);
    if (!text) return;
    const canonical = canonicalFactKey(key);
    const previous = facts.get(canonical);
    if (!previous || (!previous.verified && verified)) facts.set(canonical, { value: text, source, verified });
  };
  add('name', user.name, 'local_identity', true);
  add('email', user.email || user.gmail_email, 'local_identity', true);

  const manual = nodes.filter((node) => node.source === 'manual');
  for (const node of manual) {
    const value = node.value && typeof node.value === 'object' && !Array.isArray(node.value)
      ? node.value as Record<string, unknown>
      : {};
    if (node.kind === 'personal' || node.kind === 'contact') {
      for (const [key, raw] of Object.entries(value)) add(key, raw, 'profile_manual', true);
    } else if (node.kind === 'education') {
      add('school', value.school, 'profile_manual', true);
      add('degree', value.degree, 'profile_manual', true);
      add('graduation_year', value.graduation_year, 'profile_manual', true);
      add('education_level', value.level, 'profile_manual', true);
      add(
        `education_${node.id}`,
        [value.degree, value.school, value.graduation_year, value.level]
          .filter((part) => typeof part === 'string' && part.trim())
          .join(' — '),
        'profile_manual',
        true,
      );
    } else if (node.kind === 'work') {
      add('employer', value.employer, 'profile_manual', true);
      add('role', value.role, 'profile_manual', true);
      add('experience_years', value.years, 'profile_manual', true);
      add('work_description', value.description, 'profile_manual', true);
      add(
        `experience_${node.id}`,
        [value.role, value.employer, value.years, value.description]
          .filter((part) => typeof part === 'string' && part.trim())
          .join(' — '),
        'profile_manual',
        true,
      );
    }
  }
  const manualSkills = manual
    .filter((node) => node.kind === 'skill')
    .map((node) => candidateTextValue(node.value && typeof node.value === 'object' ? (node.value as Record<string, unknown>).name : null))
    .filter((value): value is string => Boolean(value));
  const manualLanguages = manual
    .filter((node) => node.kind === 'language')
    .map((node) => candidateTextValue(node.value && typeof node.value === 'object' ? (node.value as Record<string, unknown>).name : null))
    .filter((value): value is string => Boolean(value));
  if (manualSkills.length) add('skills', manualSkills.join(', '), 'profile_manual', true);
  if (manualLanguages.length) add('languages', manualLanguages.join(', '), 'profile_manual', true);

  // Preferences have no trustworthy provenance in the legacy shape. Keep them
  // visible as proposals, but never let sync mark them application-ready.
  for (const [key, value] of Object.entries(prefs.apply_profile)) {
    add(key, value, 'profile_proposal', false);
  }

  // Synchronization is authoritative for profile-section facts. If the user
  // clears or deletes a formerly confirmed field, keeping the old canonical
  // row verified would silently resurrect stale truth in later applications.
  const currentManualFactKeys = [...facts.entries()]
    .filter(([, fact]) => fact.source === 'profile_manual')
    .map(([key]) => key);
  const staleManualFacts = await db.candidateFact.findMany({
    where: {
      user_id: user.id,
      source: 'profile_manual',
      verified: true,
      ...(currentManualFactKeys.length ? { key: { notIn: currentManualFactKeys } } : {}),
    },
  });
  for (const fact of staleManualFacts) {
    await revokeCandidateFactWithRevision(
      user.id,
      fact.id,
      'profile_manual_revoked',
      db,
    );
  }

  for (const [key, fact] of facts) {
    await upsertCandidateFact({
      userId: user.id,
      key,
      value: fact.value,
      source: fact.source,
      verified: fact.verified,
      confidence: fact.verified ? 1 : 0.6,
    }, db);
  }
  const manualAnswers = manual.filter((node) => node.kind === 'answer');
  const currentManualAnswerKeys = manualAnswers.flatMap((node) => {
    const value = node.value && typeof node.value === 'object' && !Array.isArray(node.value)
      ? node.value as Record<string, unknown>
      : {};
    const question = String(node.key ?? value.question ?? '').trim();
    const answer = candidateTextValue(value);
    return question && answer ? [canonicalAnswerKey(question)] : [];
  });
  const staleManualAnswers = await db.candidateAnswer.findMany({
    where: {
      user_id: user.id,
      source: 'profile_manual',
      verified: true,
      ...(currentManualAnswerKeys.length ? { key: { notIn: currentManualAnswerKeys } } : {}),
    },
  });
  for (const answer of staleManualAnswers) {
    await revokeCandidateAnswerWithRevision(
      user.id,
      answer.id,
      'profile_manual_revoked',
      db,
    );
  }
  for (const node of manualAnswers) {
    const value = node.value && typeof node.value === 'object' && !Array.isArray(node.value)
      ? node.value as Record<string, unknown>
      : {};
    const question = String(node.key ?? value.question ?? '').trim();
    const answer = candidateTextValue(value);
    if (!question || !answer) continue;
    await upsertCandidateAnswer({ userId: user.id, question, answer, source: 'profile_manual', verified: true, confidence: 1 }, db);
  }
  return { facts: facts.size, answers: manualAnswers.length };
}

export async function syncCandidateMemory(user: User, db?: CandidateSyncDb) {
  if (db) return syncCandidateMemoryWithDb(user, db);
  return prisma.$transaction((tx) => syncCandidateMemoryWithDb(user, tx));
}

export type VerifiedCandidateValue = {
  value: string;
  sourceKind: 'VERIFIED_FACT' | 'VERIFIED_ANSWER';
  sourceId: string;
  canonicalKey: string;
};

export type VerifiedCandidateReference = VerifiedCandidateValue & {
  sensitivity: string;
  source: string;
  aliases: string[];
};

/**
 * Return the only application-ready candidate values. Legacy profile JSON,
 * CV extraction and model proposals are deliberately absent. Values remain
 * local to the host; callers that build external prompts must additionally use
 * `externalModelCandidateSnapshot`, which excludes identity/contact and
 * sensitive facts.
 */
export async function verifiedCandidateSnapshot(
  userId: string,
  tx?: Prisma.TransactionClient,
): Promise<VerifiedCandidateReference[]> {
  const client = tx ?? prisma;
  const [facts, answers] = await Promise.all([
    client.candidateFact.findMany({
      where: { user_id: userId, verified: true },
      orderBy: [{ sensitivity: 'asc' }, { key: 'asc' }],
    }),
    client.candidateAnswer.findMany({
      where: { user_id: userId, verified: true },
      orderBy: [{ use_count: 'desc' }, { key: 'asc' }],
    }),
  ]);

  const [factRevisions, answerRevisions] = await Promise.all([
    facts.length
      ? client.candidateFactRevision.findMany({
          where: { user_id: userId, fact_id: { in: facts.map((fact) => fact.id) }, status: 'VERIFIED' },
          orderBy: [{ fact_id: 'asc' }, { revision: 'desc' }],
        })
      : [],
    answers.length
      ? client.candidateAnswerRevision.findMany({
          where: { user_id: userId, answer_id: { in: answers.map((answer) => answer.id) }, status: 'VERIFIED' },
          orderBy: [{ answer_id: 'asc' }, { revision: 'desc' }],
        })
      : [],
  ]);
  const latestFactRevision = new Map<string, (typeof factRevisions)[number]>();
  for (const revision of factRevisions) {
    if (!latestFactRevision.has(revision.fact_id)) latestFactRevision.set(revision.fact_id, revision);
  }
  const latestAnswerRevision = new Map<string, (typeof answerRevisions)[number]>();
  for (const revision of answerRevisions) {
    if (!latestAnswerRevision.has(revision.answer_id)) latestAnswerRevision.set(revision.answer_id, revision);
  }

  const result: VerifiedCandidateReference[] = [];
  for (const fact of facts) {
    const revision = latestFactRevision.get(fact.id);
    // Application truth must be reproducible. A canonical row without an
    // immutable verified revision is deliberately not application-ready.
    if (!revision) continue;
    const value = candidateTextValue(fact.value);
    if (!value) continue;
    result.push({
      value,
      sourceKind: 'VERIFIED_FACT',
      sourceId: revision.id,
      canonicalKey: fact.key,
      sensitivity: fact.sensitivity,
      source: fact.source,
      aliases: Array.isArray(fact.aliases)
        ? fact.aliases.filter((alias): alias is string => typeof alias === 'string')
        : [],
    });
  }
  for (const answer of answers) {
    const revision = latestAnswerRevision.get(answer.id);
    if (!revision) continue;
    const value = candidateTextValue(answer.answer);
    if (!value) continue;
    result.push({
      value,
      sourceKind: 'VERIFIED_ANSWER',
      sourceId: revision.id,
      canonicalKey: answer.key,
      sensitivity: answer.sensitivity,
      source: answer.source,
      aliases: [
        answer.canonical_question,
        ...(Array.isArray(answer.aliases)
          ? answer.aliases.filter((alias): alias is string => typeof alias === 'string')
          : []),
      ],
    });
  }
  return result;
}

export async function verifiedApplicationProfile(userId: string): Promise<Record<string, string>> {
  const snapshot = await verifiedCandidateSnapshot(userId);
  const profile: Record<string, string> = {};
  for (const ref of snapshot) {
    if (ref.sourceKind === 'VERIFIED_FACT') {
      profile[ref.canonicalKey] = ref.value;
      continue;
    }
    for (const alias of ref.aliases) {
      const key = canonicalFactKey(alias);
      if (key && !profile[key]) profile[key] = ref.value;
    }
  }
  return profile;
}

const EXTERNAL_IDENTITY_KEYS = new Set([
  'name',
  'email',
  'phone',
  'address',
  'postal_code',
  'date_of_birth',
  'personal_number',
  'citizenship',
]);

function containsExternalModelRestrictedData(ref: VerifiedCandidateReference): boolean {
  const key = ref.canonicalKey.toLowerCase();
  const value = ref.value;
  return (
    /name|namn|email|mail|phone|telefon|mobile|mobil|address|adress|postal|postnummer|birth|fodelse|födelse|person|national.?id|passport|passnummer|citizen|medborg|authorization|arbetstill|salary|lön|lon|availability|tillgang|tillgäng|notice|uppsag|uppsäg|gender|kön|kon|ethnic|race|disab|funktions|veteran|legal|attest|background|bakgrund|language|språk|sprak/.test(key) ||
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(value) ||
    /\b(?:19|20)?\d{6}[-+]?\d{4}\b/.test(value) ||
    /\b(?:\+?\d[\s().-]?){8,}\d\b/.test(value) ||
    /\b(?:otp|2fa|mfa|bankid|magic link|verifieringskod|engångskod)\b/i.test(value)
  );
}

/**
 * Data-reduced fact refs for document generation. No raw CV, identity/contact,
 * HIGH/SENSITIVE value, OTP or legal/demographic answer crosses the model
 * boundary. Identity/contact is injected locally after generation.
 */
export async function externalModelCandidateSnapshot(userId: string): Promise<VerifiedCandidateReference[]> {
  const snapshot = await verifiedCandidateSnapshot(userId);
  const identityValues = snapshot
    .filter((ref) =>
      ref.sourceKind === 'VERIFIED_FACT' && EXTERNAL_IDENTITY_KEYS.has(ref.canonicalKey),
    )
    .map((ref) => ref.value.trim().toLowerCase())
    .filter((value) => value.length >= 4);
  return snapshot.filter((ref) =>
    ref.sourceKind === 'VERIFIED_FACT' &&
    ref.sensitivity === 'NORMAL' &&
    !EXTERNAL_IDENTITY_KEYS.has(ref.canonicalKey) &&
    !containsExternalModelRestrictedData(ref) &&
    !identityValues.some((identity) => ref.value.toLowerCase().includes(identity)),
  );
}

export async function resolveVerifiedCandidateValue(userId: string, label: string): Promise<VerifiedCandidateValue | null> {
  const canonical = canonicalFactKey(label);
  const fact = await prisma.candidateFact.findUnique({ where: { user_id_key: { user_id: userId, key: canonical } } });
  const factText = fact?.verified ? candidateTextValue(fact.value) : null;
  if (factText && fact) return { value: factText, sourceKind: 'VERIFIED_FACT', sourceId: fact.id, canonicalKey: fact.key };
  const normalized = normalize(label);
  const answers = await prisma.candidateAnswer.findMany({
    where: { user_id: userId, verified: true },
    orderBy: { use_count: 'desc' },
    take: 200,
  });
  const match = answers.find((answer) => {
    const aliases = Array.isArray(answer.aliases) ? answer.aliases.filter((value): value is string => typeof value === 'string') : [];
    return [answer.canonical_question, ...aliases].some((question) => {
      const candidate = normalize(question);
      if (!candidate || !normalized) return false;
      return candidate === normalized ||
        ` ${candidate} `.includes(` ${normalized} `) ||
        ` ${normalized} `.includes(` ${candidate} `);
    });
  });
  if (!match) return null;
  await prisma.candidateAnswer.update({ where: { id: match.id }, data: { use_count: { increment: 1 }, last_used_at: new Date() } });
  const answer = candidateTextValue(match.answer);
  return answer ? { value: answer, sourceKind: 'VERIFIED_ANSWER', sourceId: match.id, canonicalKey: match.key } : null;
}

export async function resolveCandidateValue(userId: string, label: string): Promise<string | null> {
  return (await resolveVerifiedCandidateValue(userId, label))?.value ?? null;
}
