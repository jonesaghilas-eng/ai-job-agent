import type { ProfileNode } from '@prisma/client';
import { prisma } from './db';

/**
 * Personal profile graph.
 *
 * One store, five node kinds. CV variants and answer templates are *derived
 * views* over this — not separate tables. The point of the graph is contextual
 * weighting: for a given job we rank nodes by `relevance` so the *right*
 * experience/answer activates per job-type, instead of dumping a flat CV into
 * every prompt.
 *
 * Relevance is computed by `scoreRelevance` — a lexical overlap scorer today,
 * with a clean seam to swap in embedding cosine later (the `relevance` column
 * already exists to cache it). Lexical is dependency-free and already fixes the
 * "wrong CV bits fire" failure; embeddings are the upgrade, not a prerequisite.
 */

export const ProfileKind = {
  FACT: 'fact',
  PREFERENCE: 'preference',
  CONSTRAINT: 'constraint',
  EXPERIENCE: 'experience',
  ANSWER: 'answer',
} as const;

export type ProfileKind = (typeof ProfileKind)[keyof typeof ProfileKind];

export function nodeText(node: Pick<ProfileNode, 'key' | 'value'>): string {
  const v = node.value as Record<string, unknown> | null;
  const text = v && typeof v.text === 'string' ? v.text : '';
  return [node.key, text].filter(Boolean).join(' — ');
}

// ── Relevance ────────────────────────────────────────────────────────────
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

/**
 * Relevance of a node's text to a job context, 0..1. Lexical overlap normalized
 * by the node's own size (so a short, on-point node isn't penalized vs a long
 * one). Swap this body for embedding cosine without touching callers.
 */
export function scoreRelevance(text: string, jobText: string): number {
  const a = tokenize(text);
  const b = tokenize(jobText);
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const t of a) if (b.has(t)) overlap++;
  return Math.min(1, overlap / Math.sqrt(a.size));
}

// ── Reads ────────────────────────────────────────────────────────────────
export function getProfileNodes(userId: string, kind?: ProfileKind) {
  return prisma.profileNode.findMany({
    where: { user_id: userId, ...(kind ? { kind } : {}) },
    orderBy: { updated_at: 'desc' },
  });
}

export interface RankedNode {
  node: ProfileNode;
  relevance: number;
}

/**
 * Select the most relevant nodes for a job. This is what the form-fill / answer
 * step calls instead of a flat lookup.
 */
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

/**
 * The most job-relevant profile nodes, formatted for injection into the core
 * scoring/strategy/letter prompts — so matching and letters use the RIGHT
 * experience per role, not a flat CV dump. Empty string when nothing relevant.
 */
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
  text: string;
  key?: string;
  source?: string;
}) {
  return prisma.profileNode.create({
    data: {
      user_id: args.userId,
      kind: args.kind,
      key: args.key ?? null,
      value: { text: args.text },
      source: args.source ?? 'manual',
    },
  });
}

/** Delete a node, scoped to the owner so one user can't delete another's. */
export async function deleteNode(userId: string, id: string): Promise<boolean> {
  const res = await prisma.profileNode.deleteMany({ where: { id, user_id: userId } });
  return res.count > 0;
}

/** Import pasted text (e.g. a LinkedIn profile) into experience nodes. */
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

// ── Seeding ──────────────────────────────────────────────────────────────
/**
 * Bootstrap the graph from the legacy single `cv_text` field. Idempotent: only
 * seeds when the user has no `experience` nodes yet. Splits the CV into chunks
 * (blank-line-separated paragraphs / bullet groups) as experience nodes.
 */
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
