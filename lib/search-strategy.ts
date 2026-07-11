import type { Preferences } from './preferences';
import type { RawJob } from './sources/types';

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
  'säljare': ['butikssäljare', 'försäljare', 'innesäljare', 'fältsäljare', 'sales', 'säljare butik', 'butiksmedarbetare'],
  'butikssäljare': ['säljare', 'butiksmedarbetare', 'butiksbiträde', 'store salesperson', 'retail sales'],
  'butiksmedarbetare': ['butikssäljare', 'butiksbiträde', 'säljare', 'butikspersonal'],
  'försäljare': ['säljare', 'butikssäljare', 'innesäljare', 'account manager'],
  'innesäljare': ['säljare', 'telefonförsäljare', 'inside sales', 'mötesbokare'],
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
export function ruleBasedExpand(baseQueries: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  function add(s: string) {
    const key = s.trim().toLowerCase();
    if (!key || seen.has(key)) return;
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

  return out.slice(0, 32); // safety cap sized for the richer synonym map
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
  const expanded = ruleBasedExpand(base);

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

  return ordered.slice(0, 16);
}

/**
 * Cheap source-level filter applied to raw jobs BEFORE any AI sees them:
 * drop dealbreaker keywords and excluded companies immediately. Never drops on
 * missing data — uncertainty is the scorer's job, this only removes certainties.
 */
export function sourceLevelFilter(prefs: Preferences): (job: RawJob) => boolean {
  const excludeKeywords = prefs.exclude_keywords.map((k) => k.trim().toLowerCase()).filter(Boolean);
  const excludeCompanies = prefs.exclude_companies.map((c) => c.trim().toLowerCase()).filter(Boolean);
  return (job: RawJob) => {
    const company = job.company.toLowerCase();
    if (excludeCompanies.some((c) => company.includes(c))) return false;
    const haystack = `${job.title} ${job.description}`.toLowerCase();
    if (excludeKeywords.some((k) => haystack.includes(k))) return false;
    return true;
  };
}
