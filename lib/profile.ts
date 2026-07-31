import { z } from 'zod';
import { Prisma } from '@prisma/client';
import type { ProfileNode, User } from '@prisma/client';
import { prisma } from './db';
import { parsePreferences } from './preferences';

/**
 * Personal profile graph.
 *
 * One store, many node kinds. CV variants and answer templates are derived views
 * over this — not separate tables. The graph is the source of truth for the
 * worker's application data; `Preferences.apply_profile` is kept only as a
 * fallback/cache.
 */

export const ProfileKind = {
  FACT: 'fact',
  PREFERENCE: 'preference',
  CONSTRAINT: 'constraint',
  EXPERIENCE: 'experience',
  ANSWER: 'answer',
  // v3 profile sections
  PERSONAL: 'personal',
  CONTACT: 'contact',
  EDUCATION: 'education',
  WORK: 'work',
  SKILL: 'skill',
  LANGUAGE: 'language',
  DOCUMENT: 'document',
  COVER_LETTER: 'cover_letter',
} as const;

export type ProfileKind = (typeof ProfileKind)[keyof typeof ProfileKind];

export const PROFILE_SECTION_KINDS = new Set<string>(Object.values(ProfileKind));

// ── Value schemas for structured profile nodes ───────────────────────────

const nonemptyString = z.string().trim().min(1);

export const personalValueSchema = z.object({
  name: z.string().optional(),
  address: z.string().optional(),
  city: z.string().optional(),
  postal_code: z.string().optional(),
  country: z.string().optional(),
  date_of_birth: z.string().optional(),
  personal_number: z.string().optional(),
  citizenship: z.string().optional(),
  work_authorization: z.string().optional(),
  availability: z.string().optional(),
  notice_period: z.string().optional(),
  salary_expectation: z.string().optional(),
  driving_license: z.string().optional(),
  reference: z.string().optional(),
});

export const contactValueSchema = z.object({
  email: z.string().optional(),
  phone: z.string().optional(),
  linkedin: z.string().optional(),
  github: z.string().optional(),
  portfolio: z.string().optional(),
  website: z.string().optional(),
});

export const educationValueSchema = z.object({
  school: nonemptyString,
  degree: nonemptyString,
  // A CV often names a school and programme but omits dates or formal level.
  // Preserve that absence instead of forcing the person to invent a value
  // merely to confirm a locally extracted CV draft.
  graduation_year: z.string().optional().default(''),
  level: z.string().optional().default(''),
});

export const workValueSchema = z.object({
  employer: nonemptyString,
  role: nonemptyString,
  // Periods are likewise optional source evidence, never defaulted or guessed.
  years: z.string().optional().default(''),
  description: z.string().optional(),
});

export const skillValueSchema = z.object({
  name: nonemptyString,
  level: z.string().optional(),
});

export const languageValueSchema = z.object({
  name: nonemptyString,
  level: z.string().optional(),
});

export const documentValueSchema = z.object({
  name: nonemptyString,
  filename: nonemptyString,
  mime: nonemptyString,
  file: nonemptyString, // base64
  type: z.enum(['cv', 'cover_letter', 'certificate', 'other']).default('other'),
});

export const coverLetterValueSchema = z.object({
  title: nonemptyString,
  text: nonemptyString,
});

export const answerValueSchema = z.object({
  text: nonemptyString,
  question: z.string().optional(),
});

export type ProfilePersonal = z.infer<typeof personalValueSchema>;
export type ProfileContact = z.infer<typeof contactValueSchema>;
export type ProfileEducation = z.infer<typeof educationValueSchema>;
export type ProfileWork = z.infer<typeof workValueSchema>;
export type ProfileSkill = z.infer<typeof skillValueSchema>;
export type ProfileLanguage = z.infer<typeof languageValueSchema>;
export type ProfileDocument = z.infer<typeof documentValueSchema> & { id: string };
export type ProfileCoverLetter = z.infer<typeof coverLetterValueSchema> & { id: string };
export type ProfileAnswer = { question: string; answer: string };

/** A read-only, user-owned view of the canonical facts and legacy onboarding
 * notes that do not fit one of the structured profile forms yet.  This is a
 * projection only: CandidateFact remains the application source of truth. */
export type ProfileFact = {
  key: string;
  value: string;
  origin: 'VERIFIED_FACT' | 'ONBOARDING_NOTE';
  sensitivity: string;
};

export interface Profile {
  user: {
    id: string;
    name: string;
    email: string | null;
    cv_text: string;
    cv_filename: string | null;
    cv_mime: string | null;
    cv_file: string | null;
  };
  personal: ProfilePersonal;
  contact: ProfileContact;
  education: ProfileEducation[];
  work: ProfileWork[];
  skills: ProfileSkill[];
  languages: ProfileLanguage[];
  documents: ProfileDocument[];
  coverLetters: ProfileCoverLetter[];
  answers: ProfileAnswer[];
  /** Visible in the profile's “Fakta” view. Kept optional for API compatibility. */
  facts?: ProfileFact[];
}

export type ApplyProfile = Record<string, string>;

function applyProfileKey(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
}

// ── Text extraction ──────────────────────────────────────────────────────

function textFromValue(value: unknown, kind?: string): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || Array.isArray(value)) return '';
  const v = value as Record<string, unknown>;
  if (typeof v.text === 'string' && v.text.trim()) return v.text.trim();

  const pieces: string[] = [];
  if (typeof v.question === 'string') pieces.push(v.question);
  if (typeof v.answer === 'string') pieces.push(v.answer);
  if (typeof v.title === 'string') pieces.push(v.title);
  if (typeof v.name === 'string') pieces.push(v.name);
  if (typeof v.employer === 'string' && typeof v.role === 'string') {
    pieces.push(`${v.role} — ${v.employer}`);
  }
  if (typeof v.years === 'string') pieces.push(v.years);
  if (typeof v.description === 'string') pieces.push(v.description);
  if (typeof v.school === 'string' && typeof v.degree === 'string') {
    pieces.push(`${v.degree}, ${v.school}`);
  }
  if (typeof v.graduation_year === 'string') pieces.push(v.graduation_year);
  if (typeof v.level === 'string') pieces.push(v.level);

  if (pieces.length === 0) {
    if (kind === 'document' && typeof v.filename === 'string') return v.filename;
    if (kind === 'personal' || kind === 'contact') {
      return Object.entries(v)
        .filter(([, val]) => typeof val === 'string' && val.trim())
        .map(([k, val]) => `${k}: ${val}`)
        .join('; ');
    }
    return '';
  }

  return [...new Set(pieces.filter((p) => p.trim()))].join(' — ');
}

export function nodeText(node: Pick<ProfileNode, 'key' | 'value' | 'kind'>): string {
  const v = node.value as Record<string, unknown> | null;
  const text = textFromValue(v, node.kind ?? undefined);
  return [node.key, text].filter(Boolean).join(' — ');
}

// ── Relevance ────────────────────────────────────────────────────────────
const PROFILE_NODE_CACHE_TTL_MS = 5_000;
const profileNodeCache = new Map<string, { nodes: ProfileNode[]; at: number }>();

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'you', 'are', 'our', 'this', 'that', 'från', 'och',
  'att', 'som', 'med', 'för', 'den', 'det', 'ett', 'till', 'har', 'vi', 'er',
  'a', 'an', 'of', 'to', 'in', 'on', 'is', 'as', 'we', 'i',
]);

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 2 && !STOPWORDS.has(t)),
  );
}

export function scoreRelevance(text: string, jobText: string): number {
  const a = tokenize(text);
  const b = tokenize(jobText);
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const t of a) if (b.has(t)) overlap++;
  return Math.min(1, overlap / Math.sqrt(a.size));
}

export async function getProfileNodes(userId: string, kind?: ProfileKind) {
  const cacheKey = `${userId}:${kind ?? 'all'}`;
  const now = Date.now();
  const cached = profileNodeCache.get(cacheKey);
  if (cached && now - cached.at < PROFILE_NODE_CACHE_TTL_MS) return cached.nodes;
  const nodes = await prisma.profileNode.findMany({
    where: { user_id: userId, ...(kind ? { kind } : {}) },
    orderBy: { updated_at: 'desc' },
  });
  profileNodeCache.set(cacheKey, { nodes, at: now });
  return nodes;
}

export function clearProfileNodeCache() {
  profileNodeCache.clear();
}

export interface RankedNode {
  node: ProfileNode;
  relevance: number;
}

export async function selectRelevant(args: {
  userId: string;
  jobText: string;
  kind?: ProfileKind;
  limit?: number;
}): Promise<RankedNode[]> {
  const nodes = await getProfileNodes(args.userId, args.kind);
  return nodes
    .map((node) => ({ node, relevance: scoreRelevance(nodeText(node), args.jobText) }))
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, args.limit ?? 5);
}

export async function profileHighlights(userId: string, jobText: string, limit = 6): Promise<string> {
  const ranked = await selectRelevant({ userId, jobText, limit });
  const top = ranked.filter((r) => r.relevance > 0);
  if (top.length === 0) return '';
  return 'RELEVANT EXPERIENCE (most applicable to this role):\n' + top.map((r) => `- ${nodeText(r.node)}`).join('\n');
}

// ── Writes ───────────────────────────────────────────────────────────────
export function createNode(args: {
  userId: string;
  kind: ProfileKind;
  text?: string;
  key?: string;
  source?: string;
  value?: Record<string, unknown>;
}) {
  const value: Record<string, unknown> =
    args.value ?? (args.text ? { text: args.text } : {});
  return prisma.profileNode.create({
    data: {
      user_id: args.userId,
      kind: args.kind,
      key: args.key ?? null,
      value: value as Prisma.InputJsonValue,
      source: args.source ?? 'manual',
    },
  });
}

export async function deleteNode(userId: string, id: string): Promise<boolean> {
  const res = await prisma.profileNode.deleteMany({ where: { id, user_id: userId } });
  return res.count > 0;
}

export async function deleteNodesByKind(userId: string, kind: ProfileKind) {
  return prisma.profileNode.deleteMany({ where: { user_id: userId, kind } });
}

export async function importText(userId: string, text: string, source = 'import'): Promise<number> {
  const chunks = text
    .split(/\n\s*\n/)
    .map((c) => c.trim())
    .filter((c) => c.length > 10);
  if (chunks.length === 0) return 0;
  await prisma.profileNode.createMany({
    data: chunks.map((t) => ({
      user_id: userId,
      kind: ProfileKind.EXPERIENCE,
      value: { text: t },
      source,
    })),
  });
  return chunks.length;
}

export async function seedNodesFromCvText(userId: string, cvText: string): Promise<number> {
  if (!cvText || !cvText.trim()) return 0;
  const existing = await prisma.profileNode.count({
    where: { user_id: userId, kind: ProfileKind.EXPERIENCE },
  });
  if (existing > 0) return 0;

  const chunks = cvText
    .split(/\n\s*\n/)
    .map((c) => c.trim())
    .filter((c) => c.length > 10);

  if (chunks.length === 0) return 0;

  await prisma.profileNode.createMany({
    data: chunks.map((text) => ({
      user_id: userId,
      kind: ProfileKind.EXPERIENCE,
      value: { text },
      source: 'cv_import',
    })),
  });
  return chunks.length;
}

// ── Profile source of truth ──────────────────────────────────────────────

function firstNodeOfKind(nodes: ProfileNode[], kind: ProfileKind) {
  return nodes.find((n) => n.kind === kind);
}

function nodesOfKind(nodes: ProfileNode[], kind: ProfileKind | ProfileKind[]) {
  const kinds = Array.isArray(kind) ? kind : [kind];
  return nodes.filter((n) => kinds.includes(n.kind as ProfileKind));
}

function parseSafe<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function mergePersonal(
  user: User,
  nodeValue?: ProfilePersonal,
  verifiedValues: Partial<ProfilePersonal> = {},
): ProfilePersonal {
  const base = personalValueSchema.parse({});
  const fromNode = parseSafe(personalValueSchema, nodeValue) ?? {};
  return {
    ...base,
    ...verifiedValues,
    ...fromNode,
    name: fromNode.name ?? verifiedValues.name ?? user.name ?? '',
  };
}

function mergeContact(
  user: User,
  nodeValue?: ProfileContact,
  verifiedValues: Partial<ProfileContact> = {},
): ProfileContact {
  const base = contactValueSchema.parse({});
  const fromNode = parseSafe(contactValueSchema, nodeValue) ?? {};
  return {
    ...base,
    ...verifiedValues,
    ...fromNode,
    email: fromNode.email ?? verifiedValues.email ?? user.email ?? '',
  };
}

function parseEducationNode(node: ProfileNode): ProfileEducation | undefined {
  return parseSafe(educationValueSchema, node.value);
}

function parseWorkNode(node: ProfileNode): ProfileWork | undefined {
  const value = node.value as Record<string, unknown> | null;
  if (!value) return undefined;
  if (typeof value.text === 'string') {
    // legacy text experience node
    const text = value.text.trim();
    const firstLine = text.split(/\n/)[0].trim();
    const [role, employer] = firstLine.includes(' at ') ? firstLine.split(' at ') : [firstLine, ''];
    return {
      employer: (employer || role).trim(),
      role: employer ? role.trim() : '',
      years: '',
      description: text,
    };
  }
  return parseSafe(workValueSchema, value);
}

function parseSkillNode(node: ProfileNode): ProfileSkill | undefined {
  const value = node.value as Record<string, unknown> | null;
  if (!value) return undefined;
  if (typeof value.text === 'string') {
    return { name: value.text.trim(), level: '' };
  }
  return parseSafe(skillValueSchema, value);
}

function parseLanguageNode(node: ProfileNode): ProfileLanguage | undefined {
  const value = node.value as Record<string, unknown> | null;
  if (!value) return undefined;
  if (typeof value.text === 'string') {
    return { name: value.text.trim(), level: '' };
  }
  return parseSafe(languageValueSchema, value);
}

function parseDocumentNode(node: ProfileNode): ProfileDocument | undefined {
  const value = node.value as Record<string, unknown> | null;
  const parsed = parseSafe(documentValueSchema, value);
  if (!parsed) return undefined;
  return { ...parsed, id: node.id };
}

function parseCoverLetterNode(node: ProfileNode): ProfileCoverLetter | undefined {
  const value = node.value as Record<string, unknown> | null;
  const parsed = parseSafe(coverLetterValueSchema, value);
  if (!parsed) return undefined;
  return { ...parsed, id: node.id };
}

function parseAnswerNode(node: ProfileNode): ProfileAnswer | undefined {
  const value = node.value as Record<string, unknown> | null;
  if (!value) return undefined;
  const question = (node.key ?? (value.question as string) ?? '').trim();
  const answer = value.text as string ?? '';
  if (!question || !answer) return undefined;
  return { question, answer };
}

function documentFromUserCv(user: User): ProfileDocument | undefined {
  if (!user.cv_file) return undefined;
  return {
    id: 'user-cv',
    name: user.cv_filename || 'CV',
    filename: user.cv_filename || 'CV.pdf',
    mime: user.cv_mime || 'application/octet-stream',
    file: user.cv_file,
    type: 'cv',
  };
}

export async function getProfile(user: User): Promise<Profile> {
  const [nodes, verifiedFacts] = await Promise.all([
    getProfileNodes(user.id),
    prisma.candidateFact.findMany({
      where: { user_id: user.id, verified: true },
      orderBy: [{ confidence: 'desc' }, { key: 'asc' }],
    }),
  ]);
  const personalNode = firstNodeOfKind(nodes, ProfileKind.PERSONAL);
  const contactNode = firstNodeOfKind(nodes, ProfileKind.CONTACT);

  const factValues = new Map<string, string>();
  const facts: ProfileFact[] = [];
  for (const fact of verifiedFacts) {
    const value = textFromValue(fact.value).trim();
    if (!value) continue;
    factValues.set(fact.key, value);
    facts.push({ key: fact.key, value, origin: 'VERIFIED_FACT', sensitivity: fact.sensitivity });
  }

  // Older onboarding versions stored user-entered goals and notes in generic
  // ProfileNodes. They are still valid profile context, but they do not map to
  // a structured form such as Work or Education. Keep them visible instead of
  // making a successful sign-in appear to have erased a profile.
  const factKeys = new Set(facts.map((fact) => applyProfileKey(fact.key)));
  const onboardingSummaryKinds = new Set<string>([
    ProfileKind.FACT,
    ProfileKind.PREFERENCE,
    ProfileKind.CONSTRAINT,
    ProfileKind.EXPERIENCE,
  ]);
  for (const node of nodes) {
    if (node.source !== 'onboarding' || !onboardingSummaryKinds.has(node.kind)) continue;
    const key = node.key?.trim() || 'Onboarding';
    const value = textFromValue(node.value, node.kind).trim();
    const normalizedKey = applyProfileKey(key);
    if (!value || factKeys.has(normalizedKey)) continue;
    facts.push({ key, value, origin: 'ONBOARDING_NOTE', sensitivity: 'NORMAL' });
    factKeys.add(normalizedKey);
  }

  const personalFactKeys = Object.keys(personalValueSchema.shape) as Array<keyof ProfilePersonal>;
  const contactFactKeys = Object.keys(contactValueSchema.shape) as Array<keyof ProfileContact>;
  const personalFacts = Object.fromEntries(
    personalFactKeys.flatMap((key) => factValues.has(key) ? [[key, factValues.get(key)!]] : []),
  ) as Partial<ProfilePersonal>;
  const contactFacts = Object.fromEntries(
    contactFactKeys.flatMap((key) => factValues.has(key) ? [[key, factValues.get(key)!]] : []),
  ) as Partial<ProfileContact>;

  const personal = mergePersonal(
    user,
    personalNode ? (personalNode.value as Record<string, unknown>) : undefined,
    personalFacts,
  );
  const contact = mergeContact(
    user,
    contactNode ? (contactNode.value as Record<string, unknown>) : undefined,
    contactFacts,
  );

  const education = nodesOfKind(nodes, ProfileKind.EDUCATION).map(parseEducationNode).filter(Boolean) as ProfileEducation[];
  const work = nodesOfKind(nodes, [ProfileKind.WORK, ProfileKind.EXPERIENCE]).map(parseWorkNode).filter(Boolean) as ProfileWork[];
  const skills = nodesOfKind(nodes, ProfileKind.SKILL).map(parseSkillNode).filter(Boolean) as ProfileSkill[];
  const languages = nodesOfKind(nodes, ProfileKind.LANGUAGE).map(parseLanguageNode).filter(Boolean) as ProfileLanguage[];
  if (skills.length === 0 && factValues.get('skills')) {
    skills.push(...factValues.get('skills')!
      .split(/[,;\n]+/)
      .map((name) => name.trim())
      .filter(Boolean)
      .map((name) => ({ name, level: '' })));
  }
  if (languages.length === 0 && factValues.get('languages')) {
    languages.push(...factValues.get('languages')!
      .split(/[,;\n]+/)
      .map((name) => name.trim())
      .filter(Boolean)
      .map((name) => ({ name, level: '' })));
  }
  const documents = nodesOfKind(nodes, ProfileKind.DOCUMENT)
    .map(parseDocumentNode)
    .filter(Boolean) as ProfileDocument[];
  const cvDoc = documentFromUserCv(user);
  if (cvDoc) documents.unshift(cvDoc);

  const coverLetters = nodesOfKind(nodes, ProfileKind.COVER_LETTER)
    .map(parseCoverLetterNode)
    .filter(Boolean) as ProfileCoverLetter[];

  const answers = nodesOfKind(nodes, ProfileKind.ANSWER)
    .map(parseAnswerNode)
    .filter(Boolean) as ProfileAnswer[];

  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      cv_text: user.cv_text,
      cv_filename: user.cv_filename,
      cv_mime: user.cv_mime,
      cv_file: user.cv_file,
    },
    personal,
    contact,
    education,
    work,
    skills,
    languages,
    documents,
    coverLetters,
    answers,
    facts,
  };
}

export async function getProfileByUserId(userId: string): Promise<Profile> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  return getProfile(user);
}

/**
 * Flatten the profile into the key/value map the worker and form-filler use.
 * `Preferences.apply_profile` is only a fallback/cache for missing keys.
 */
export async function getApplyProfile(user: User): Promise<ApplyProfile> {
  const [profile, prefs] = await Promise.all([
    getProfile(user),
    Promise.resolve(parsePreferences(user.preferences_json)),
  ]);

  const map: ApplyProfile = {};

  // Personal
  const personal = profile.personal;
  if (personal.name) map.name = personal.name;
  if (personal.address) map.address = personal.address;
  if (personal.city) map.city = personal.city;
  if (personal.postal_code) map.postal_code = personal.postal_code;
  if (personal.country) map.country = personal.country;
  if (personal.date_of_birth) map.date_of_birth = personal.date_of_birth;
  if (personal.personal_number) map.personal_number = personal.personal_number;
  if (personal.citizenship) map.citizenship = personal.citizenship;
  if (personal.work_authorization) map.work_authorization = personal.work_authorization;
  if (personal.availability) map.availability = personal.availability;
  if (personal.notice_period) map.notice_period = personal.notice_period;
  if (personal.salary_expectation) map.salary_expectation = personal.salary_expectation;
  if (personal.driving_license) map.driving_license = personal.driving_license;
  if (personal.reference) map.reference = personal.reference;

  // Contact
  const contact = profile.contact;
  if (contact.email) map.email = contact.email;
  if (contact.phone) map.phone = contact.phone;
  if (contact.linkedin) map.linkedin = contact.linkedin;
  if (contact.github) map.github = contact.github;
  if (contact.portfolio) map.portfolio = contact.portfolio;
  if (contact.website) map.website = contact.website;

  // Education
  const firstEducation = profile.education[0];
  if (firstEducation) {
    if (firstEducation.school) map.school = firstEducation.school;
    if (firstEducation.degree) map.degree = firstEducation.degree;
    if (firstEducation.graduation_year) map.graduation_year = firstEducation.graduation_year;
    if (firstEducation.level) map.education_level = firstEducation.level;
  }

  // Work
  const firstWork = profile.work[0];
  if (firstWork) {
    if (firstWork.employer) map.employer = firstWork.employer;
    if (firstWork.role) map.role = firstWork.role;
    if (firstWork.years) {
      map.years = firstWork.years;
      map.experience_years = firstWork.years;
    }
    if (firstWork.description) map.work_description = firstWork.description;
  }

  // Skills
  if (profile.skills.length) {
    map.skills = profile.skills.map((s) => s.name).join(', ');
    map.skill = profile.skills[0].name;
  }

  // Languages
  if (profile.languages.length) {
    map.languages = profile.languages.map((l) => l.name).join(', ');
    map.language = profile.languages[0].name;
  }

  // Answers
  for (const a of profile.answers) {
    if (a.question && a.answer) {
      const key = applyProfileKey(a.question);
      if (key && !map[key]) map[key] = a.answer;
    }
  }

  // Fallback/cache from Preferences.apply_profile for any missing keys
  for (const [key, value] of Object.entries(prefs.apply_profile)) {
    if (!map[key] && value.trim()) map[key] = value.trim();
  }

  // Legacy apply_phone
  if (!map.phone && prefs.apply_phone.trim()) map.phone = prefs.apply_phone.trim();

  // Canonical memory is the convergence layer for onboarding, CV/profile data
  // and previously answered portal questions. It fills gaps but never silently
  // overwrites an explicit profile-section value.
  const [facts, answers] = await Promise.all([
    prisma.candidateFact.findMany({
      where: { user_id: user.id, verified: true },
      orderBy: { confidence: 'desc' },
    }).catch(() => []),
    prisma.candidateAnswer.findMany({
      where: { user_id: user.id, verified: true },
      orderBy: [{ use_count: 'desc' }, { confidence: 'desc' }],
    }).catch(() => []),
  ]);
  for (const fact of facts) {
    const value = fact.value as unknown;
    const text = typeof value === 'string'
      ? value
      : value && typeof value === 'object' && !Array.isArray(value) && typeof (value as { text?: unknown }).text === 'string'
        ? (value as { text: string }).text
        : '';
    if (!map[fact.key] && text.trim()) map[fact.key] = text.trim();
  }
  for (const answer of answers) {
    const value = answer.answer as unknown;
    const text = typeof value === 'string'
      ? value
      : value && typeof value === 'object' && !Array.isArray(value) && typeof (value as { text?: unknown }).text === 'string'
        ? (value as { text: string }).text
        : '';
    if (!text.trim()) continue;
    const aliases = Array.isArray(answer.aliases)
      ? answer.aliases.filter((value): value is string => typeof value === 'string')
      : [];
    const keys = [answer.canonical_question, ...aliases]
      .map(applyProfileKey)
      .filter(Boolean);
    for (const key of keys) {
      if (!map[key]) map[key] = text.trim();
    }
  }

  return map;
}

// ── Profile section updates ──────────────────────────────────────────────

export async function setProfileSection(
  userId: string,
  kind: ProfileKind,
  payload: Record<string, unknown> | Record<string, unknown>[],
) {
  await deleteNodesByKind(userId, kind);
  const items = Array.isArray(payload) ? payload : [payload];
  if (items.length === 0) return;
  await prisma.profileNode.createMany({
    data: items.map((value) => ({
      user_id: userId,
      kind,
      key: null,
      value: value as Prisma.InputJsonValue,
      source: 'manual',
    })),
  });
  clearProfileNodeCache();
}

export async function setPersonal(userId: string, value: Record<string, unknown>) {
  const parsed = parseSafe(personalValueSchema, value) ?? {};
  await deleteNodesByKind(userId, ProfileKind.PERSONAL);
  await prisma.profileNode.create({
    data: { user_id: userId, kind: ProfileKind.PERSONAL, key: null, value: parsed as Prisma.InputJsonValue, source: 'manual' },
  });
  clearProfileNodeCache();
}

export async function setContact(userId: string, value: Record<string, unknown>) {
  const parsed = parseSafe(contactValueSchema, value) ?? {};
  await deleteNodesByKind(userId, ProfileKind.CONTACT);
  await prisma.profileNode.create({
    data: { user_id: userId, kind: ProfileKind.CONTACT, key: null, value: parsed as Prisma.InputJsonValue, source: 'manual' },
  });
  clearProfileNodeCache();
}

export async function setEducation(userId: string, items: Record<string, unknown>[]) {
  const parsed = items.map((i) => parseSafe(educationValueSchema, i)).filter(Boolean) as Record<string, unknown>[];
  await setProfileSection(userId, ProfileKind.EDUCATION, parsed);
}

export async function setWork(userId: string, items: Record<string, unknown>[]) {
  const parsed = items.map((i) => parseSafe(workValueSchema, i)).filter(Boolean) as Record<string, unknown>[];
  await setProfileSection(userId, ProfileKind.WORK, parsed);
}

export async function setSkills(userId: string, items: Record<string, unknown>[]) {
  const parsed = items.map((i) => parseSafe(skillValueSchema, i)).filter(Boolean) as Record<string, unknown>[];
  await setProfileSection(userId, ProfileKind.SKILL, parsed);
}

export async function setLanguages(userId: string, items: Record<string, unknown>[]) {
  const parsed = items.map((i) => parseSafe(languageValueSchema, i)).filter(Boolean) as Record<string, unknown>[];
  await setProfileSection(userId, ProfileKind.LANGUAGE, parsed);
}

export async function setCoverLetters(userId: string, items: Record<string, unknown>[]) {
  const parsed = items.map((i) => parseSafe(coverLetterValueSchema, i)).filter(Boolean) as Record<string, unknown>[];
  await setProfileSection(userId, ProfileKind.COVER_LETTER, parsed);
}

export async function setAnswers(userId: string, items: Record<string, unknown>[]) {
  await deleteNodesByKind(userId, ProfileKind.ANSWER);
  const parsed = items
    .map((a) => ({ question: typeof a.question === 'string' ? a.question : '', answer: typeof a.answer === 'string' ? a.answer : '' }))
    .filter((a) => a.question && a.answer);
  if (parsed.length === 0) return;
  await prisma.profileNode.createMany({
    data: parsed.map((a) => ({
      user_id: userId,
      kind: ProfileKind.ANSWER,
      key: a.question,
      value: { text: a.answer } as Prisma.InputJsonValue,
      source: 'manual',
    })),
  });
  clearProfileNodeCache();
}

export async function upsertDocument(userId: string, value: Omit<ProfileDocument, 'id'>): Promise<ProfileDocument> {
  const node = await prisma.profileNode.create({
    data: {
      user_id: userId,
      kind: ProfileKind.DOCUMENT,
      key: null,
      value: value as Prisma.InputJsonValue,
      source: 'manual',
    },
  });
  return parseDocumentNode(node)!;
}
