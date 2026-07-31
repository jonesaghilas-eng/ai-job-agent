/**
 * Per-user search & tailoring preferences.
 *
 * Stored as JSON on `User.preferences_json`. This is the single source of truth
 * for HOW the agent searches and tailors for each user. It drives three places:
 *   - sourcing  → `searchQueries()` (which role searches to run)
 *   - scoring   → `preferenceSummary()` injected into the scoring prompt so a
 *                 job is judged against THIS user's wants/dealbreakers
 *   - tailoring → `preferenceSummary()` (tone + notes) in strategy/cover letter
 *
 * Backward compatible with the old `{ query, min_score, locations }` shape.
 */

export type RemoteMode = 'any' | 'remote' | 'hybrid' | 'onsite';
export type AutonomyMode = 'OFF' | 'REVIEW_EACH' | 'AUTONOMOUS';
export type BrowserProviderStatus = 'unknown' | 'logged_in' | 'logged_out' | 'blocked';

export interface BrowserProviderHealth {
  provider: string;
  status: BrowserProviderStatus;
  lastCheckedAt: string | null;
  loginUrl: string;
  detail?: string | null;
}

export interface Preferences {
  google_profile: {
    email: string;
    name: string;
    picture: string;
    synced_at: string;
  };
  queries: string[]; // one or more role searches
  locations: string[];
  remote: RemoteMode;
  employment_types: string[]; // e.g. full-time, part-time, contract, internship
  seniority: string[]; // e.g. junior, mid, senior, lead
  min_salary: number | null;
  currency: string;
  industries: string[]; // target sectors
  preferred_companies: string[]; // positive examples, never a hard allow-list
  exclude_companies: string[]; // never apply here
  must_have: string[]; // keywords that should be present
  exclude_keywords: string[]; // dealbreakers
  languages: string[];
  min_score: number; // 0..1 threshold to draft
  tone: string; // preferred cover-letter voice
  notes: string; // freeform extra guidance for the AI
  current_role: string; // what the candidate does today (grounding)
  strategy: string; // AI-synthesized positioning: how to present this candidate truthfully
  compiled_profile: string; // concise CV/profile synthesis used by scoring and form automation
  work_authorization: string; // eligibility — a HARD constraint, always injected
  must_not_claim: string; // anti-hallucination guardrail — a HARD constraint, always injected
  auto_apply: boolean; // true → auto-send email applications during a run (else draft for review)
  auto_submit: boolean; // true → the browser agent submits complete form applications itself (no review)
  quiet_hours: string; // "23-7" pauses applying in that window (Europe/Stockholm); '' = 24/7
  daily_apply_cap: number; // max real submits per day (worker-enforced anti-spam)
  intake_answers: Record<string, string>; // raw onboarding answers, so the wizard reloads exactly
  browserbase_context_id: string; // the user's persistent cloud-browser context (apply-browser login)
  browser_health: BrowserProviderHealth[];
  apply_account_email: string; // email the worker may use for ATS accounts/forms
  apply_account_auto_create: boolean; // true -> create candidate accounts when a site requires one
  portal_account_consent_version: string; // exact policy version for autonomous account creation
  external_model_consent_version: string; // exact redacted OpenRouter data-sharing policy
  // ── v4: version-bound autonomy policy ──────────────────────────────────
  autonomy_policy_version: string; // 'nexus-autonomy-v1' or ''
  submit_consent_version: string; // 'nexus-autonomy-v1' if the user has opted into autonomous submit
  email_send_consent_version: string; // 'nexus-autonomy-v1' if the user has opted into autonomous email
  cv_upload_consent_version: string; // 'nexus-autonomy-v1' if the user has opted into autonomous CV upload
  terms_consent_version: string; // 'nexus-autonomy-v1' if the user has opted into autonomous terms acceptance
  autonomy_enabled: boolean; // master kill-switch for autonomous side effects
  autonomy_paused: boolean; // user-requested pause; takes precedence over individual consents
  autonomy_mode: AutonomyMode; // explicit operating mode; default is safe review-first
  engine_order: ('playwright' | 'stagehand' | 'skyvern')[]; // allowed engine order
  source_allow_list: string[]; // empty = all allowed except block list
  source_block_list: string[]; // never source from these IDs
  apply_phone: string; // candidate phone number for required "Telefon/Phone" form fields
  // Self-growing "application info" the user fills in the Profile tab: a flexible
  // key->answer map (phone, address, city, work permit, salary, …) the worker uses
  // to fill form fields, plus fields the agent has REQUESTED because it hit a
  // required field it couldn't answer.
  apply_profile: Record<string, string>;
  apply_requests: { key: string; label: string; context?: string; asked_at?: string }[];
  // Self-improving engine memory: per provider (Teamtailor, Recman, …) counts of
  // verified/failed outcomes per engine. The worker reads it to pick the engine
  // order that historically works on that portal, and writes back every outcome.
  apply_engine_stats: Record<string, Record<string, { ok: number; fail: number; lastAt: string }>>;
  // Short conversational memory for Telegram follow-ups. This is deliberately
  // bounded; durable user facts belong in `facts` / ProfileNode instead.
  telegram_context: Array<{ role: 'user' | 'assistant'; text: string; at: string }>;
  // Telegram notifications: the linked chat id + a transient link code used only
  // during the connect handshake. When set, the agent pings the user on blockers
  // and sends a daily digest — so she can turn it on and walk away.
  telegram_chat_id: string;
  telegram_link_code: string;
  telegram_last_digest: string; // ISO date of the last digest sent (dedupe)
  // One-click session connector: a secret token the browser extension uses to push
  // the user's logged-in cookies to her account (no Browserbase, no manual export).
  apply_connector_token: string;
  // Portals (by company) that hit a login/CAPTCHA wall with no session — the worker
  // stops grinding their sibling jobs and asks the user to connect the session once.
  apply_session_needed: string[];
  // Telegram-agent memory: free-form facts the bot learns about the user during chat.
  // Each fact has a label and a value so it can be recalled by topic.
  facts: { label: string; value: string; created_at: string }[];
}

export const DEFAULT_PREFERENCES: Preferences = {
  google_profile: { email: '', name: '', picture: '', synced_at: '' },
  queries: [],
  locations: [],
  remote: 'any',
  employment_types: [],
  seniority: [],
  min_salary: null,
  currency: 'SEK',
  industries: [],
  preferred_companies: [],
  exclude_companies: [],
  must_have: [],
  exclude_keywords: [],
  languages: [],
  min_score: 0.85,
  tone: '',
  notes: '',
  current_role: '',
  strategy: '',
  compiled_profile: '',
  work_authorization: '',
  must_not_claim: '',
  auto_apply: false,
  auto_submit: false,
  quiet_hours: '',
  daily_apply_cap: 3,
  intake_answers: {},
  browserbase_context_id: '',
  browser_health: [],
  apply_account_email: '',
  apply_account_auto_create: false,
  portal_account_consent_version: '',
  external_model_consent_version: '',
  autonomy_policy_version: '',
  submit_consent_version: '',
  email_send_consent_version: '',
  cv_upload_consent_version: '',
  terms_consent_version: '',
  autonomy_enabled: false,
  autonomy_paused: false,
  autonomy_mode: 'REVIEW_EACH',
  engine_order: ['playwright', 'stagehand', 'skyvern'],
  source_allow_list: [],
  source_block_list: [],
  apply_phone: '',
  apply_profile: {},
  apply_requests: [],
  apply_engine_stats: {},
  telegram_context: [],
  telegram_chat_id: '',
  telegram_link_code: '',
  telegram_last_digest: '',
  apply_connector_token: '',
  apply_session_needed: [],
  facts: [],
};

/** Parse the per-provider engine outcome stats, dropping malformed entries. */
const engineStats = (v: unknown): Preferences['apply_engine_stats'] => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Preferences['apply_engine_stats'] = {};
  for (const [provider, engines] of Object.entries(v as Record<string, unknown>).slice(0, 40)) {
    if (!engines || typeof engines !== 'object' || Array.isArray(engines)) continue;
    const cleaned: Record<string, { ok: number; fail: number; lastAt: string }> = {};
    for (const [engine, s] of Object.entries(engines as Record<string, unknown>).slice(0, 8)) {
      const stat = s as { ok?: unknown; fail?: unknown; lastAt?: unknown };
      if (!stat || typeof stat !== 'object') continue;
      cleaned[engine] = {
        ok: Math.max(0, Number(stat.ok) || 0),
        fail: Math.max(0, Number(stat.fail) || 0),
        lastAt: typeof stat.lastAt === 'string' ? stat.lastAt : new Date(0).toISOString(),
      };
    }
    if (Object.keys(cleaned).length > 0) out[provider] = cleaned;
  }
  return out;
};

/** Parse a stored string→string map (e.g. raw intake answers), ignoring junk. */
const strMap = (v: unknown): Record<string, string> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string') out[k] = val;
  }
  return out;
};

const strArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((s) => s.trim()) : [];

const VALID_ENGINES = new Set(['playwright', 'stagehand', 'skyvern']);
const engineOrder = (v: unknown): ('playwright' | 'stagehand' | 'skyvern')[] => {
  const arr = Array.isArray(v)
    ? v.filter((x): x is ('playwright' | 'stagehand' | 'skyvern') => typeof x === 'string' && VALID_ENGINES.has(x))
    : [];
  return arr.length > 0 ? arr : [...DEFAULT_PREFERENCES.engine_order];
};

/** Parse the agent's "please fill this" requests: [{ key, label, context?, asked_at? }]. Deduped by key. */
const applyRequests = (v: unknown): Preferences['apply_requests'] => {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: Preferences['apply_requests'] = [];
  for (const item of v) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const key = typeof r.key === 'string' ? r.key.trim() : '';
    const label = typeof r.label === 'string' ? r.label.trim() : '';
    const context = typeof r.context === 'string' ? r.context.trim() : undefined;
    const askedAt = typeof r.asked_at === 'string' ? r.asked_at : undefined;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const entry: Preferences['apply_requests'][number] = { key, label: label || key };
    if (context) entry.context = context;
    if (askedAt) entry.asked_at = askedAt;
    out.push(entry);
  }
  return out.slice(0, 50);
};

const facts = (v: unknown): Preferences['facts'] => {
  if (!Array.isArray(v)) return [];
  const out: Preferences['facts'] = [];
  for (const item of v) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const label = typeof r.label === 'string' ? r.label.trim() : '';
    const value = typeof r.value === 'string' ? r.value.trim() : '';
    if (!label || !value) continue;
    out.push({
      label,
      value: value.slice(0, 2000),
      created_at: typeof r.created_at === 'string' ? r.created_at : new Date().toISOString(),
    });
  }
  return out.slice(0, 200);
};

const telegramContext = (v: unknown): Preferences['telegram_context'] => {
  if (!Array.isArray(v)) return [];
  const out: Preferences['telegram_context'] = [];
  for (const item of v) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const role = row.role === 'assistant' ? 'assistant' : 'user';
    const text = typeof row.text === 'string' ? row.text.trim().slice(0, 2000) : '';
    if (!text) continue;
    out.push({
      role,
      text,
      at: typeof row.at === 'string' ? row.at : new Date().toISOString(),
    });
  }
  return out.slice(-20);
};

const browserHealth = (v: unknown): BrowserProviderHealth[] => {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x): BrowserProviderHealth[] => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) return [];
    const r = x as Record<string, unknown>;
    const status = ['unknown', 'logged_in', 'logged_out', 'blocked'].includes(String(r.status))
      ? (r.status as BrowserProviderStatus)
      : 'unknown';
    if (typeof r.provider !== 'string' || typeof r.loginUrl !== 'string') return [];
    return [{
      provider: r.provider,
      status,
      lastCheckedAt: typeof r.lastCheckedAt === 'string' ? r.lastCheckedAt : null,
      loginUrl: r.loginUrl,
      detail: typeof r.detail === 'string' ? r.detail : null,
    }];
  });
};

const REMOTE: RemoteMode[] = ['any', 'remote', 'hybrid', 'onsite'];
const AUTONOMY_MODES: AutonomyMode[] = ['OFF', 'REVIEW_EACH', 'AUTONOMOUS'];

/** Parse stored preferences JSON into the full shape (back-compatible). */
export function parsePreferences(json: string | null | undefined): Preferences {
  if (!json) return { ...DEFAULT_PREFERENCES };
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }

  // Back-compat: single `query` -> queries[].
  const queries = strArray(p.queries);
  const legacyQuery = typeof p.query === 'string' && p.query.trim() ? [p.query.trim()] : [];
  const resolvedQueries = queries.length ? queries : legacyQuery.length ? legacyQuery : DEFAULT_PREFERENCES.queries;

  return {
    google_profile: (() => {
      const value = p.google_profile;
      const profile = value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
      return {
        email: typeof profile.email === 'string' ? profile.email.trim() : '',
        name: typeof profile.name === 'string' ? profile.name.trim() : '',
        picture: typeof profile.picture === 'string' ? profile.picture.trim() : '',
        synced_at: typeof profile.synced_at === 'string' ? profile.synced_at : '',
      };
    })(),
    queries: resolvedQueries,
    locations: strArray(p.locations),
    remote: REMOTE.includes(p.remote as RemoteMode) ? (p.remote as RemoteMode) : 'any',
    employment_types: strArray(p.employment_types),
    seniority: strArray(p.seniority),
    min_salary: typeof p.min_salary === 'number' && Number.isFinite(p.min_salary) ? p.min_salary : null,
    currency: typeof p.currency === 'string' && p.currency.trim() ? p.currency.trim() : 'SEK',
    industries: strArray(p.industries),
    preferred_companies: strArray(p.preferred_companies),
    exclude_companies: strArray(p.exclude_companies),
    must_have: strArray(p.must_have),
    exclude_keywords: strArray(p.exclude_keywords),
    languages: strArray(p.languages),
    min_score: typeof p.min_score === 'number' ? Math.min(1, Math.max(0, p.min_score)) : DEFAULT_PREFERENCES.min_score,
    tone: typeof p.tone === 'string' ? p.tone.trim() : '',
    notes: typeof p.notes === 'string' ? p.notes.trim() : '',
    current_role: typeof p.current_role === 'string' ? p.current_role.trim() : '',
    strategy: typeof p.strategy === 'string' ? p.strategy.trim() : '',
    compiled_profile: typeof p.compiled_profile === 'string' ? p.compiled_profile.trim() : '',
    work_authorization: typeof p.work_authorization === 'string' ? p.work_authorization.trim() : '',
    must_not_claim: typeof p.must_not_claim === 'string' ? p.must_not_claim.trim() : '',
    auto_apply: p.auto_apply === true,
    auto_submit: p.auto_submit === true,
    quiet_hours: typeof p.quiet_hours === 'string' && /^\d{1,2}\s*-\s*\d{1,2}$/.test(p.quiet_hours.trim()) ? p.quiet_hours.trim() : '',
    daily_apply_cap: typeof p.daily_apply_cap === 'number' ? Math.min(3, Math.max(0, Math.round(p.daily_apply_cap))) : DEFAULT_PREFERENCES.daily_apply_cap,
    intake_answers: strMap(p.intake_answers),
    apply_profile: strMap(p.apply_profile),
    apply_requests: applyRequests(p.apply_requests),
    browserbase_context_id: typeof p.browserbase_context_id === 'string' ? p.browserbase_context_id : '',
    browser_health: browserHealth(p.browser_health),
    apply_phone: typeof p.apply_phone === 'string' ? p.apply_phone.trim() : '',
    apply_account_email: typeof p.apply_account_email === 'string' ? p.apply_account_email.trim() : '',
    apply_account_auto_create: p.apply_account_auto_create === true,
    portal_account_consent_version: typeof p.portal_account_consent_version === 'string' ? p.portal_account_consent_version.trim() : '',
    external_model_consent_version: typeof p.external_model_consent_version === 'string' ? p.external_model_consent_version.trim() : '',
    autonomy_policy_version: typeof p.autonomy_policy_version === 'string' ? p.autonomy_policy_version.trim() : '',
    submit_consent_version: typeof p.submit_consent_version === 'string' ? p.submit_consent_version.trim() : '',
    email_send_consent_version: typeof p.email_send_consent_version === 'string' ? p.email_send_consent_version.trim() : '',
    cv_upload_consent_version: typeof p.cv_upload_consent_version === 'string' ? p.cv_upload_consent_version.trim() : '',
    terms_consent_version: typeof p.terms_consent_version === 'string' ? p.terms_consent_version.trim() : '',
    autonomy_enabled: p.autonomy_enabled === true,
    autonomy_paused: p.autonomy_paused === true,
    autonomy_mode: AUTONOMY_MODES.includes(p.autonomy_mode as AutonomyMode)
      ? p.autonomy_mode as AutonomyMode
      : DEFAULT_PREFERENCES.autonomy_mode,
    engine_order: engineOrder(p.engine_order),
    source_allow_list: strArray(p.source_allow_list),
    source_block_list: strArray(p.source_block_list),
    apply_engine_stats: engineStats(p.apply_engine_stats),
    telegram_context: telegramContext(p.telegram_context),
    telegram_chat_id: typeof p.telegram_chat_id === 'string' ? p.telegram_chat_id.trim() : '',
    telegram_link_code: typeof p.telegram_link_code === 'string' ? p.telegram_link_code.trim() : '',
    telegram_last_digest: typeof p.telegram_last_digest === 'string' ? p.telegram_last_digest : '',
    apply_connector_token: typeof p.apply_connector_token === 'string' ? p.apply_connector_token.trim() : '',
    apply_session_needed: strArray(p.apply_session_needed).slice(0, 100),
    facts: facts(p.facts),
  };
}

/** Sanitize an incoming partial update, falling back to the current values. */
export function sanitizePreferences(incoming: unknown, current: Preferences): Preferences {
  const p = (incoming ?? {}) as Record<string, unknown>;
  const pick = <T>(v: unknown, fallback: T, ok: (x: unknown) => boolean): T => (ok(v) ? (v as T) : fallback);
  return {
    google_profile: current.google_profile,
    queries: Array.isArray(p.queries) ? strArray(p.queries) : current.queries,
    locations: Array.isArray(p.locations) ? strArray(p.locations) : current.locations,
    remote: REMOTE.includes(p.remote as RemoteMode) ? (p.remote as RemoteMode) : current.remote,
    employment_types: Array.isArray(p.employment_types) ? strArray(p.employment_types) : current.employment_types,
    seniority: Array.isArray(p.seniority) ? strArray(p.seniority) : current.seniority,
    min_salary:
      p.min_salary === null
        ? null
        : typeof p.min_salary === 'number' && Number.isFinite(p.min_salary)
          ? p.min_salary
          : current.min_salary,
    currency: pick(p.currency, current.currency, (x) => typeof x === 'string' && x.trim() !== ''),
    industries: Array.isArray(p.industries) ? strArray(p.industries) : current.industries,
    preferred_companies: Array.isArray(p.preferred_companies) ? strArray(p.preferred_companies) : current.preferred_companies,
    exclude_companies: Array.isArray(p.exclude_companies) ? strArray(p.exclude_companies) : current.exclude_companies,
    must_have: Array.isArray(p.must_have) ? strArray(p.must_have) : current.must_have,
    exclude_keywords: Array.isArray(p.exclude_keywords) ? strArray(p.exclude_keywords) : current.exclude_keywords,
    languages: Array.isArray(p.languages) ? strArray(p.languages) : current.languages,
    min_score: typeof p.min_score === 'number' ? Math.min(1, Math.max(0, p.min_score)) : current.min_score,
    tone: pick(p.tone, current.tone, (x) => typeof x === 'string'),
    notes: pick(p.notes, current.notes, (x) => typeof x === 'string'),
    current_role: pick(p.current_role, current.current_role, (x) => typeof x === 'string'),
    strategy: pick(p.strategy, current.strategy, (x) => typeof x === 'string'),
    compiled_profile: pick(p.compiled_profile, current.compiled_profile, (x) => typeof x === 'string'),
    work_authorization: pick(p.work_authorization, current.work_authorization, (x) => typeof x === 'string'),
    must_not_claim: pick(p.must_not_claim, current.must_not_claim, (x) => typeof x === 'string'),
    auto_apply: typeof p.auto_apply === 'boolean' ? p.auto_apply : current.auto_apply,
    auto_submit: typeof p.auto_submit === 'boolean' ? p.auto_submit : current.auto_submit,
    quiet_hours: typeof p.quiet_hours === 'string' ? (/^\d{1,2}\s*-\s*\d{1,2}$/.test(p.quiet_hours.trim()) ? p.quiet_hours.trim() : '') : current.quiet_hours,
    daily_apply_cap: typeof p.daily_apply_cap === 'number' ? Math.min(3, Math.max(0, Math.round(p.daily_apply_cap))) : current.daily_apply_cap,
    intake_answers:
      p.intake_answers && typeof p.intake_answers === 'object' && !Array.isArray(p.intake_answers)
        ? strMap(p.intake_answers)
        : current.intake_answers,
    apply_profile:
      p.apply_profile && typeof p.apply_profile === 'object' && !Array.isArray(p.apply_profile)
        ? strMap(p.apply_profile)
        : current.apply_profile,
    apply_requests: Array.isArray(p.apply_requests) ? applyRequests(p.apply_requests) : current.apply_requests,
    browserbase_context_id: pick(p.browserbase_context_id, current.browserbase_context_id, (x) => typeof x === 'string'),
    browser_health: Array.isArray(p.browser_health) ? browserHealth(p.browser_health) : current.browser_health,
    apply_phone: pick(p.apply_phone, current.apply_phone, (x) => typeof x === 'string'),
    apply_account_email: pick(p.apply_account_email, current.apply_account_email, (x) => typeof x === 'string'),
    apply_account_auto_create: typeof p.apply_account_auto_create === 'boolean' ? p.apply_account_auto_create : current.apply_account_auto_create,
    portal_account_consent_version: pick(p.portal_account_consent_version, current.portal_account_consent_version, (x) => typeof x === 'string'),
    external_model_consent_version: pick(p.external_model_consent_version, current.external_model_consent_version, (x) => typeof x === 'string'),
    autonomy_policy_version: pick(p.autonomy_policy_version, current.autonomy_policy_version, (x) => typeof x === 'string'),
    submit_consent_version: pick(p.submit_consent_version, current.submit_consent_version, (x) => typeof x === 'string'),
    email_send_consent_version: pick(p.email_send_consent_version, current.email_send_consent_version, (x) => typeof x === 'string'),
    cv_upload_consent_version: pick(p.cv_upload_consent_version, current.cv_upload_consent_version, (x) => typeof x === 'string'),
    terms_consent_version: pick(p.terms_consent_version, current.terms_consent_version, (x) => typeof x === 'string'),
    autonomy_enabled: typeof p.autonomy_enabled === 'boolean' ? p.autonomy_enabled : current.autonomy_enabled,
    autonomy_paused: typeof p.autonomy_paused === 'boolean' ? p.autonomy_paused : current.autonomy_paused,
    autonomy_mode: AUTONOMY_MODES.includes(p.autonomy_mode as AutonomyMode)
      ? p.autonomy_mode as AutonomyMode
      : current.autonomy_mode,
    engine_order: Array.isArray(p.engine_order) ? engineOrder(p.engine_order) : current.engine_order,
    source_allow_list: Array.isArray(p.source_allow_list) ? strArray(p.source_allow_list) : current.source_allow_list,
    source_block_list: Array.isArray(p.source_block_list) ? strArray(p.source_block_list) : current.source_block_list,
    apply_engine_stats:
      p.apply_engine_stats && typeof p.apply_engine_stats === 'object' && !Array.isArray(p.apply_engine_stats)
        ? engineStats(p.apply_engine_stats)
        : current.apply_engine_stats,
    telegram_context: Array.isArray(p.telegram_context)
      ? telegramContext(p.telegram_context)
      : current.telegram_context,
    telegram_chat_id: pick(p.telegram_chat_id, current.telegram_chat_id, (x) => typeof x === 'string'),
    telegram_link_code: pick(p.telegram_link_code, current.telegram_link_code, (x) => typeof x === 'string'),
    telegram_last_digest: pick(p.telegram_last_digest, current.telegram_last_digest, (x) => typeof x === 'string'),
    apply_connector_token: pick(p.apply_connector_token, current.apply_connector_token, (x) => typeof x === 'string'),
    apply_session_needed: Array.isArray(p.apply_session_needed) ? strArray(p.apply_session_needed).slice(0, 100) : current.apply_session_needed,
    facts: Array.isArray(p.facts) ? facts(p.facts) : current.facts,
  };
}

/** The role searches to run during sourcing (never empty). */
export function searchQueries(p: Preferences): string[] {
  return p.queries.length ? p.queries : DEFAULT_PREFERENCES.queries;
}

/**
 * A compact natural-language summary of the user's preferences, injected into
 * scoring and tailoring prompts so the AI judges/writes for THIS user. Only
 * non-empty fields are included.
 */
export function preferenceSummary(p: Preferences): string {
  const lines: string[] = [];
  if (p.current_role) lines.push(`Currently works as: ${p.current_role}`);
  if (p.queries.length) lines.push(`Roles of interest: ${p.queries.join(', ')}`);
  if (p.locations.length) {
    const remoteNote = p.remote === 'remote' || p.remote === 'hybrid' || p.remote === 'any'
      ? ' (remote roles are also acceptable)'
      : '';
    lines.push(
      `HARD CONSTRAINT — location: only ${p.locations.join(' or ')}${remoteNote}. ` +
      `A job in any other city is a poor match — score it low.`,
    );
  }
  if (p.remote !== 'any') lines.push(`Work mode: ${p.remote}`);
  if (p.employment_types.length) lines.push(`Employment types: ${p.employment_types.join(', ')}`);
  if (p.seniority.length) lines.push(`Seniority: ${p.seniority.join(', ')}`);
  if (p.min_salary) lines.push(`Minimum salary: ${p.min_salary} ${p.currency}`);
  if (p.industries.length) lines.push(`Preferred industries: ${p.industries.join(', ')}`);
  if (p.preferred_companies.length) lines.push(`Positive employer examples (soft signal only): ${p.preferred_companies.join(', ')}`);
  if (p.must_have.length) lines.push(`Must-have (strongly prefer present): ${p.must_have.join(', ')}`);
  if (p.exclude_keywords.length) lines.push(`Dealbreakers (avoid): ${p.exclude_keywords.join(', ')}`);
  if (p.exclude_companies.length) lines.push(`Avoid these companies: ${p.exclude_companies.join(', ')}`);
  if (p.languages.length) lines.push(`Working languages: ${p.languages.join(', ')}`);
  if (p.tone) lines.push(`Preferred cover-letter tone: ${p.tone}`);
  if (p.notes) lines.push(`Extra guidance: ${p.notes}`);
  if (p.strategy) lines.push(`POSITIONING STRATEGY (honor this; never fabricate beyond the candidate's real CV/answers):\n${p.strategy}`);
  // Hard guardrails — always present, never dropped, so eligibility and the
  // "never claim" rule reliably reach scoring and every cover letter.
  if (p.work_authorization) lines.push(`HARD CONSTRAINT — work authorization: ${p.work_authorization}. Treat roles the candidate is ineligible for as poor matches.`);
  if (p.must_not_claim) lines.push(`HARD CONSTRAINT — never claim the following about the candidate (it is untrue or off-limits): ${p.must_not_claim}`);
  return lines.length ? lines.join('\n') : 'No specific preferences provided.';
}

/**
 * Strictly data-reduced preferences for external model prompts.
 *
 * Candidate facts belong in `externalModelCandidateSnapshot`; this summary is
 * deliberately limited to search-policy choices. It excludes identity,
 * free-form notes/strategy, salary, languages, work authorization and every
 * stored application answer so sensitive truth never crosses the model
 * boundary merely because it also exists in Preferences.
 */
export function externalPreferenceSummary(p: Preferences): string {
  const lines: string[] = [];
  if (p.queries.length) lines.push(`Target roles: ${p.queries.join(', ')}`);
  if (p.locations.length) lines.push(`Target job locations: ${p.locations.join(', ')}`);
  if (p.remote !== 'any') lines.push(`Preferred work mode: ${p.remote}`);
  if (p.employment_types.length) lines.push(`Preferred employment types: ${p.employment_types.join(', ')}`);
  if (p.seniority.length) lines.push(`Target seniority: ${p.seniority.join(', ')}`);
  if (p.industries.length) lines.push(`Preferred industries: ${p.industries.join(', ')}`);
  if (p.preferred_companies.length) lines.push(`Positive employer examples (soft signal only): ${p.preferred_companies.join(', ')}`);
  if (p.must_have.length) lines.push(`Desired vacancy attributes: ${p.must_have.join(', ')}`);
  if (p.exclude_keywords.length) lines.push(`Avoid vacancy attributes: ${p.exclude_keywords.join(', ')}`);
  if (p.exclude_companies.length) lines.push(`Avoid employers: ${p.exclude_companies.join(', ')}`);
  if (p.tone) lines.push(`Document tone: ${p.tone}`);
  return lines.length ? lines.join('\n') : 'No non-sensitive search preferences provided.';
}

/**
 * Legacy heuristic retained for diagnostics. It must not be used as a universal
 * source-level ban: quality is judged by the AI from the complete vacancy.
 */
const JUNK_TITLE = /(telefonf(ö|o)rs(ä|a)lj|telemarketing|telesales|d(ö|o)rrknack|d(ö|o)rrf(ö|o)rs(ä|a)lj|door[-\s]?to[-\s]?door|hemf(ö|o)rs(ä|a)ljning|f(ä|a)ltf(ö|o)rs(ä|a)ljning|upps(ö|o)kande f(ö|o)rs(ä|a)ljning|knacka d(ö|o)rr)/i;
const JUNK_BODY = /(endast provision|100\s*%\s*provision|ren provision|provisionsbaserad l(ö|o)n|provision only|commission[-\s]only|multi[-\s]?level|network marketing|\bmlm\b)/i;

/**
 * True when a posting is one of the unambiguous junk types above. Used by the
 * sourcing loop to skip it entirely (no spend, never surfaced). The scorer also
 * penalizes softer low-quality signals — this is only the hard floor.
 */
export function isLowQualityJob(title: string, description = ''): boolean {
  const t = title || '';
  if (JUNK_TITLE.test(t)) return true;
  // Body signal only counts as junk when the title also reads sales-ish, so we
  // don't nuke a real role that merely mentions a commission component.
  if (JUNK_BODY.test(description) && /(s(ä|a)lj|sales|f(ö|o)rs(ä|a)lj|agent)/i.test(t)) return true;
  return false;
}

/**
 * Baseline quality guidance always injected into scoring, independent of the
 * user's own dealbreakers: reward established/named employers and permanent
 * roles; push down cold-call telemarketing, door-to-door and commission-only
 * churn. Occupation fit still gates first — this only shapes quality WITHIN the
 * right occupation so we surface real employers, not staffing-mill filler.
 */
export const QUALITY_BASELINE =
  'JOB-QUALITY BASELINE (apply after occupation fit): judge the vacancy from evidence, not category stereotypes. ' +
  'Prefer a named, credible employer; concrete duties; plausible requirements; clear employment terms; and signs of a real active hire. ' +
  'Penalize vague promotional copy, perpetual high-volume recruitment funnels, fake/candidate-pool listings, missing employer or duties, ' +
  'misleading income claims, and commission-only arrangements when the ad provides no credible base terms. ' +
  'A sales, field, support, warehouse, or staffing role can still be high quality when the vacancy itself is concrete and credible.';
