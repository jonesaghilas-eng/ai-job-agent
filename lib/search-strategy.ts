import { isLowQualityJob, type Preferences } from './preferences';
import type { RawJob } from './sources/types';

export interface SearchRoleFamily {
  role: string;
  queries: string[];
  rationale: string;
  priority: number;
}

export interface IntelligentSearchPlan {
  roleFamilies: SearchRoleFamily[];
  queries: string[];
  positiveSignals: string[];
  qualityCriteria: string[];
  excludedTerms: string[];
  rationale: string;
  generatedBy: 'profile-rules' | 'ai';
}

export interface SourceEvaluation {
  allow: boolean;
  reason: 'accepted' | 'excluded_company' | 'excluded_term' | 'low_quality' | 'location';
}

/**
 * Search strategy: turn the user's stated role queries into a richer, deduped
 * set of source queries (Swedish + English synonyms, skill→role expansions,
 * location variants), and provide a cheap source-level filter that drops
 * obvious non-matches before they cost any AI scoring.
 *
 * Reconstructed from the Devin work log after the data-loss incident — same
 * public API (ruleBasedExpand, buildSearchQueries, sourceLevelFilter), synonym
 * map interpreted to cover both the sales/retail roles this candidate targets
 * and the tech roles from the original map.
 */

// Role → synonyms in both directions. Keys and values are lowercase.
const ROLE_SYNONYMS: Record<string, string[]> = {
  // Sälj / butik / service
  'säljare': ['butikssäljare', 'försäljare', 'innesäljare', 'sales', 'säljare butik', 'butiksmedarbetare'],
  'butikssäljare': ['säljare', 'butiksmedarbetare', 'butiksbiträde', 'store salesperson', 'retail sales'],
  'butiksmedarbetare': ['butikssäljare', 'butiksbiträde', 'säljare', 'butikspersonal'],
  'försäljare': ['säljare', 'butikssäljare', 'innesäljare', 'account manager'],
  'innesäljare': ['säljare', 'inside sales', 'kundrådgivare'],
  'fältsäljare': ['säljare', 'utesäljare', 'field sales', 'account manager'],
  'kundtjänst': ['kundservice', 'customer service', 'kundtjänstmedarbetare', 'kundsupport', 'support'],
  'kundservice': ['kundtjänst', 'customer service', 'kundtjänstmedarbetare'],
  'lagerarbetare': ['lagermedarbetare', 'lagerpersonal', 'warehouse worker', 'terminalarbetare', 'orderplock'],
  'lagermedarbetare': ['lagerarbetare', 'lagerpersonal', 'orderplockare'],
  // Tech (från ursprungskartan)
  'frontend developer': ['frontendutvecklare', 'front-end-utvecklare', 'webbutvecklare', 'ui-utvecklare', 'javascript-utvecklare', 'react-utvecklare', 'typescript-utvecklare', 'frontend engineer', 'web developer', 'frontend konsult'],
  'frontendutvecklare': ['frontend developer', 'front-end-utvecklare', 'webbutvecklare', 'ui-utvecklare', 'javascript-utvecklare', 'react-utvecklare', 'typescript-utvecklare', 'frontend engineer', 'web developer'],
  'webbutvecklare': ['web developer', 'frontendutvecklare', 'fullstack-utvecklare', 'javascript-utvecklare'],
  'backend developer': ['backendutvecklare', 'systemutvecklare', 'backend engineer', 'api-utvecklare'],
  'backendutvecklare': ['backend developer', 'systemutvecklare', 'backend engineer'],
  'fullstack developer': ['fullstack-utvecklare', 'fullstackutvecklare', 'systemutvecklare', 'webbutvecklare'],
  'devops engineer': ['devops', 'devops-ingenjör', 'platform engineer', 'sre'],
  'data engineer': ['dataingenjör', 'data engineer', 'etl-utvecklare'],
  'data scientist': ['datavetare', 'data scientist', 'ml-ingenjör', 'ai engineer'],
};

// Skill mentioned in a query → roles worth searching for.
const SKILL_ROLE_MAP: Record<string, string[]> = {
  'react': ['react-utvecklare', 'frontendutvecklare', 'frontend developer'],
  'python': ['pythonutvecklare', 'backend developer', 'data engineer', 'ai engineer'],
  'java': ['javautvecklare', 'backend developer'],
  'typescript': ['typescript-utvecklare', 'frontendutvecklare'],
  'node': ['node-utvecklare', 'backend developer'],
  'telekom': ['butikssäljare telekom', 'säljare elektronik'],
  'elektronik': ['butikssäljare elektronik', 'säljare hemelektronik'],
  'mode': ['butikssäljare mode', 'säljare butik kläder'],
};

/**
 * Expand base role queries with synonyms, skill→role mappings and simple
 * English→Swedish word swaps. Deterministic, no AI. Capped for safety.
 */
export function ruleBasedExpand(baseQueries: string[], excludedTerms: string[] = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const blocked = expandedExcludedTerms(excludedTerms);
  function add(s: string) {
    const key = s.trim().toLowerCase();
    if (!key || seen.has(key) || blocked.some((term) => key.includes(term))) return;
    seen.add(key);
    out.push(key);
  }

  for (const q of baseQueries) {
    const lower = q.trim().toLowerCase();
    // Always keep the original
    add(lower);

    // Add role synonyms
    for (const s of ROLE_SYNONYMS[lower] ?? []) add(s);

    // Add skill-based role expansions (e.g. "react" → "react-utvecklare")
    for (const [skill, roles] of Object.entries(SKILL_ROLE_MAP)) {
      if (lower.includes(skill)) {
        for (const r of roles) add(r);
      }
    }

    // Simple English→Swedish word swaps widen coverage on Swedish boards.
    const sv = lower
      .replace(/developer/gi, 'utvecklare')
      .replace(/engineer/gi, 'ingenjör')
      .replace(/manager/gi, 'chef')
      .replace(/scientist/gi, 'vetare')
      .replace(/analyst/gi, 'analytiker');
    if (sv !== lower) {
      add(sv);
    }
  }

  return out.slice(0, 48);
}

const EXCLUSION_FAMILIES: Array<{ match: RegExp; terms: string[] }> = [
  {
    match: /telefon|telemarketing|telesales|cold.?call|m(ö|o)tesbok/i,
    terms: ['telefonförsäljare', 'telefonförsäljning', 'telemarketing', 'telesales', 'mötesbokare', 'cold calling'],
  },
  {
    match: /d(ö|o)rr|door.?to.?door|upps(ö|o)kande|f(ä|a)ltf(ö|o)rs(ä|a)lj/i,
    terms: ['dörrförsäljning', 'dörrknackning', 'door to door', 'uppsökande försäljning', 'fältförsäljning'],
  },
  {
    match: /provision|commission|mlm|network marketing/i,
    terms: ['endast provision', 'ren provision', 'commission only', 'mlm', 'network marketing'],
  },
];

export function expandedExcludedTerms(terms: string[]): string[] {
  const out = new Set(terms.map((term) => term.trim().toLowerCase()).filter(Boolean));
  for (const term of out) {
    for (const family of EXCLUSION_FAMILIES) {
      if (family.match.test(term)) family.terms.forEach((value) => out.add(value));
    }
  }
  return [...out];
}

function dedupe(values: string[], max = 60): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const clean = value.trim().toLowerCase().replace(/\s+/g, ' ');
    const key = clean.replace(/[-\s]+/g, ' ');
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
    if (result.length >= max) break;
  }
  return result;
}

const PLACEHOLDER = /^(test|testing|none|n\/a|ok|vet inte|unknown|roll|jobb)$/i;

function meaningful(value: string): boolean {
  const clean = value.trim();
  return clean.length >= 2 && !PLACEHOLDER.test(clean);
}

function profileRoleTargets(prefs: Preferences): string[] {
  const explicit = prefs.queries.filter(meaningful);
  const text = prefs.compiled_profile || '';
  const section = text.match(/Målroller\s*:\s*([\s\S]*?)(?:\n\s*\n|\n[A-ZÅÄÖ][^\n]{2,40}:)/i)?.[1] ?? '';
  const fromSection = section
    .split('\n')
    .map((line) => line.replace(/^[\s•*\-–—]+/, '').trim())
    .filter(meaningful);
  const current = meaningful(prefs.current_role) ? [prefs.current_role] : [];
  return dedupe([...explicit, ...fromSection, ...current], 12);
}

function profileLocations(prefs: Preferences): string[] {
  if (prefs.locations.length) return prefs.locations;
  const text = `${prefs.compiled_profile} ${prefs.strategy}`;
  return ['Stockholm', 'Göteborg', 'Malmö'].filter((city) => text.toLowerCase().includes(city.toLowerCase()));
}

function profileExclusions(prefs: Preferences): string[] {
  // Only fields the user explicitly configured as source-level exclusions are
  // hard filters. Preferences mentioned narratively in strategy/CV are passed to
  // the AI quality judge instead of becoming brittle keyword bans.
  return expandedExcludedTerms(prefs.exclude_keywords);
}

/** A tenant-safe deterministic plan used for UI preview and as the AI fallback. */
export function buildDeterministicSearchPlan(prefs: Preferences): IntelligentSearchPlan {
  const excludedTerms = profileExclusions(prefs);
  const base = profileRoleTargets(prefs);
  const locations = profileLocations(prefs);
  const roleFamilies = base.map((role, index) => {
    const expanded = ruleBasedExpand([role], excludedTerms);
    const locationQueries = expanded.slice(0, 4).flatMap((query) =>
      locations.slice(0, 3).map((location) => `${query} ${location}`),
    );
    return {
      role,
      queries: dedupe([...expanded, ...locationQueries], 16),
      rationale: index === 0 ? 'Primärt mål från onboarding och profil' : 'Kompletterande mål från onboarding',
      priority: Math.max(1, 100 - index * 10),
    };
  });
  const positiveSignals = dedupe([
    ...prefs.must_have,
    ...prefs.industries,
    ...prefs.preferred_companies,
    ...prefs.seniority,
    ...prefs.employment_types,
  ], 24);
  return {
    roleFamilies,
    queries: dedupe(roleFamilies.flatMap((family) => family.queries), 60),
    positiveSignals,
    qualityCriteria: [
      'Tydlig arbetsgivare, roll och konkreta arbetsuppgifter',
      'Rimliga anställningsvillkor och krav för kandidatens nivå',
      'En verklig rekrytering snarare än en ständig volym- eller marknadsföringstratt',
      'Relevant utveckling, stabilitet eller ersättning för kandidaten',
    ],
    excludedTerms,
    rationale: 'Byggd från onboarding, CV-sammanfattning och sparade preferenser.',
    generatedBy: 'profile-rules',
  };
}

export function mergeIntelligentSearchPlan(
  base: IntelligentSearchPlan,
  ai: Omit<IntelligentSearchPlan, 'generatedBy'>,
): IntelligentSearchPlan {
  // The planner may notice experience the candidate must not claim (e.g. B2B or
  // leadership). That belongs in scoring/writing, not in the hard source filter.
  // Only explicit profile exclusions and the narrow low-quality families may
  // remove an ad before scoring.
  const excludedTerms = expandedExcludedTerms(base.excludedTerms);
  const candidates = [...ai.roleFamilies, ...base.roleFamilies]
    .map((family) => ({
      ...family,
      queries: dedupe(family.queries, 18).filter(
        (query) => !excludedTerms.some((term) => query.includes(term)),
      ),
      priority: Math.min(100, Math.max(1, Number(family.priority) || 1)),
    }))
    .filter((family) => family.role.trim() && family.queries.length)
    .sort((a, b) => b.priority - a.priority);
  const roleFamilies: SearchRoleFamily[] = [];
  for (const family of candidates) {
    const roleKey = family.role.toLowerCase();
    const existing = roleFamilies.find((item) => {
      const itemKey = item.role.toLowerCase();
      return roleKey.includes(itemKey) || itemKey.includes(roleKey) || family.queries.some((query) => item.queries.includes(query));
    });
    if (existing) {
      existing.queries = dedupe([...existing.queries, ...family.queries], 20);
      existing.priority = Math.max(existing.priority, family.priority);
    } else {
      roleFamilies.push({ ...family });
    }
    if (roleFamilies.length >= 10) break;
  }
  return {
    roleFamilies,
    queries: dedupe([...roleFamilies.flatMap((family) => family.queries), ...base.queries], 60)
      .filter((query) => !excludedTerms.some((term) => query.includes(term))),
    positiveSignals: dedupe([...ai.positiveSignals, ...base.positiveSignals], 30),
    qualityCriteria: dedupe([...ai.qualityCriteria, ...base.qualityCriteria], 20),
    excludedTerms,
    rationale: ai.rationale || base.rationale,
    generatedBy: 'ai',
  };
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Build the ordered list of source queries for one sourcing run:
 * synonym-expanded roles, plus location-bearing variants when the user has
 * stated locations. Deduped (hyphen/space-insensitive) and sorted so the most
 * targeted queries (location-bearing, Swedish) fit within the cap.
 */
export function buildSearchQueries(prefs: Preferences): string[] {
  const base = prefs.queries.length ? prefs.queries : [];
  const expanded = ruleBasedExpand(base, prefs.exclude_keywords);

  const queries = new Set<string>(expanded);
  if (prefs.locations.length) {
    // Location-bearing variants for the strongest role terms only (the
    // originals + first synonyms), so the cap isn't spent on weak combos.
    for (const q of expanded.slice(0, 8)) {
      for (const loc of prefs.locations.slice(0, 3)) {
        queries.add(`${q} ${loc}`.toLowerCase());
      }
    }
  }

  const list = Array.from(queries);

  // Deduplicate very similar queries that differ only by hyphen/space.
  const normalized = new Map<string, string>();
  const unique: string[] = [];
  for (const q of list) {
    const key = q.toLowerCase().replace(/[-\s]+/g, ' ').trim();
    if (!normalized.has(key)) {
      normalized.set(key, q);
      unique.push(q);
    }
  }

  // Sort: location-bearing first, then Swedish-tagged (heuristic: contains åäö),
  // then by length. This keeps the most targeted queries within the cap.
  const ordered = unique.sort((a, b) => {
    if (prefs.locations.length) {
      const aHasLoc = prefs.locations.some((l) => a.toLowerCase().includes(l.toLowerCase()));
      const bHasLoc = prefs.locations.some((l) => b.toLowerCase().includes(l.toLowerCase()));
      if (aHasLoc && !bHasLoc) return -1;
      if (!aHasLoc && bHasLoc) return 1;
    }
    const aSv = /[åäö]/i.test(a) ? 1 : 0;
    const bSv = /[åäö]/i.test(b) ? 1 : 0;
    if (aSv !== bSv) return bSv - aSv; // prefer Swedish queries closer to the top
    return a.length - b.length;
  });

  return ordered.slice(0, 48);
}

/**
 * Cheap source-level filter applied to raw jobs BEFORE any AI sees them:
 * drop dealbreaker keywords and excluded companies immediately. Never drops on
 * missing data — uncertainty is the scorer's job, this only removes certainties.
 */
export function sourceLevelFilter(prefs: Preferences): (job: RawJob) => boolean {
  const excludeKeywords = expandedExcludedTerms(prefs.exclude_keywords);
  const excludeCompanies = prefs.exclude_companies.map((c) => c.trim().toLowerCase()).filter(Boolean);
  return (job: RawJob) => {
    const company = job.company.toLowerCase();
    if (excludeCompanies.some((c) => company.includes(c))) return false;
    if (isLowQualityJob(job.title, job.description)) return false;
    const haystack = `${job.title} ${job.description}`.toLowerCase();
    if (excludeKeywords.some((k) => haystack.includes(k))) return false;
    return true;
  };
}

export function evaluateSourceJob(
  prefs: Preferences,
  plan: IntelligentSearchPlan,
  job: RawJob,
  locationAllowed: boolean,
): SourceEvaluation {
  const company = job.company.toLowerCase();
  if (prefs.exclude_companies.some((value) => company.includes(value.toLowerCase()))) {
    return { allow: false, reason: 'excluded_company' };
  }
  const haystack = `${job.title} ${job.description}`.toLowerCase();
  if (plan.excludedTerms.some((value) => haystack.includes(value))) {
    return { allow: false, reason: 'excluded_term' };
  }
  if (!locationAllowed) return { allow: false, reason: 'location' };
  return { allow: true, reason: 'accepted' };
}
