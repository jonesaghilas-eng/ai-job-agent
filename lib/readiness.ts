import type { User } from '@prisma/client';
import { prisma } from './db';
import { getAutonomyPolicy, AUTONOMY_POLICY_VERSION } from './autonomy/policy';
import { gmailCredentialFor } from './gmail-credentials';
import { readKeychainSecret } from './keychain';
import { MODEL_LOCK } from './model-lock';
import {
  OPENROUTER_CONSENT_VERSION,
  OPENROUTER_KEYCHAIN_SERVICE,
  getOpenRouterKeyStatus,
  openRouterKeychainAccount,
  openRouterKeychainRef,
} from './openrouter';
import { parsePreferences } from './preferences';
import { verifiedCandidateSnapshot } from './profile-memory';
import { isGlobalPauseActive } from './runtime-pause';
import { runWithTenant } from './tenant';

export interface ReadinessSnapshot {
  profileProgress: number;
  capabilities: {
    fetchReady: boolean;
    applyPrepareReady: boolean;
    emailReady: boolean;
    autonomyReady: boolean;
  };
  details: {
    identity: { ok: boolean; reason?: string };
    verifiedFacts: { ok: boolean; count: number; reason?: string };
    experienceAndSkills: { ok: boolean; count: number; reason?: string };
    jobStrategy: { ok: boolean; reason?: string };
    documentProfile: { ok: boolean; reason?: string };
    gmail: { ok: boolean; reason?: string };
    telegram: { ok: boolean; reason?: string };
    policyAndConsents: { ok: boolean; reason?: string };
  };
  blockers: string[];
}

const WEIGHTS = {
  identity: 10,
  verifiedFacts: 30,
  experienceSkills: 20,
  jobStrategy: 15,
  documentProfile: 10,
  gmail: 5,
  telegram: 5,
  policyConsents: 5,
} as const;

export interface RuntimeReadiness {
  ok: boolean;
  dbConnected: boolean;
  workerRunning: boolean;
  keychainAccessible: boolean;
  modelProviderHealthy: boolean;
  version: string;
  errors: string[];
}

export async function getRuntimeReadiness(userId: string): Promise<RuntimeReadiness> {
  return runWithTenant(userId, () => getRuntimeReadinessScoped(userId));
}

async function getRuntimeReadinessScoped(userId: string): Promise<RuntimeReadiness> {
  const errors: string[] = [];
  let dbConnected = false;
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbConnected = true;
  } catch {
    errors.push('Databasen svarar inte');
  }
  let workerRunning = false;
  try {
    const heartbeat = await prisma.serviceHeartbeat.findFirst({
      where: { service: 'worker' },
      orderBy: { last_tick_at: 'desc' },
    });
    workerRunning = Boolean(heartbeat && Date.now() - heartbeat.last_tick_at.getTime() < 60_000);
    if (!workerRunning) errors.push('Workerns heartbeat saknas eller är för gammal');
  } catch {
    errors.push('Workerns heartbeat kunde inte läsas');
  }
  const bootstrap = await readKeychainSecret(
    process.env.NEXUS_KEYCHAIN_SERVICE ?? 'com.nexus.desktop.secret',
    'NEXUS_DESKTOP_BOOTSTRAP_TOKEN',
  );
  const keychainAccessible = Boolean(bootstrap);
  if (!keychainAccessible) errors.push('Keychain kan inte verifieras');
  const providerMetadata = await prisma.apiKey.findFirst({
    where: {
      user_id: userId,
      provider: 'openrouter',
      is_active: true,
      ciphertext: openRouterKeychainRef(userId),
    },
    select: { id: true },
  }).catch(() => null);
  const modelKey = providerMetadata
    ? await readKeychainSecret(OPENROUTER_KEYCHAIN_SERVICE, openRouterKeychainAccount(userId))
    : null;
  const modelProviderHealthy = Boolean(modelKey?.trim());
  if (!modelProviderHealthy) errors.push('OpenRouter-nyckeln saknas i Keychain');
  return {
    ok: dbConnected && workerRunning && keychainAccessible && modelProviderHealthy,
    dbConnected,
    workerRunning,
    keychainAccessible,
    modelProviderHealthy,
    version: process.env.NEXT_PUBLIC_VERSION ?? 'beta',
    errors,
  };
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export async function getProfileReadiness(user: User): Promise<ReadinessSnapshot> {
  // Callers may be server components, where AsyncLocalStorage must not be
  // assumed to survive the session lookup. The user object is explicit, so
  // scope every tenant-owned read locally and never fall back to another
  // profile.
  return runWithTenant(user.id, () => getProfileReadinessScoped(user));
}

async function getProfileReadinessScoped(user: User): Promise<ReadinessSnapshot> {
  const prefs = parsePreferences(user.preferences_json);
  const policy = getAutonomyPolicy(prefs);
  const blockers: string[] = [];
  const [identity, snapshot, strategyState, apiKey, gmailConnection, telegramConnection, telegramBinding] = await Promise.all([
    user.google_sub
      ? prisma.externalIdentity.findFirst({ where: { user_id: user.id, provider: 'google', sub: user.google_sub } })
      : null,
    verifiedCandidateSnapshot(user.id),
    prisma.profileSectionState.findUnique({ where: { user_id_section: { user_id: user.id, section: 'job_strategy' } } }),
    prisma.apiKey.findFirst({
      where: { user_id: user.id, provider: 'openrouter', is_active: true, ciphertext: openRouterKeychainRef(user.id) },
    }),
    prisma.integrationConnection.findFirst({
      where: { user_id: user.id, kind: 'GMAIL', status: 'HEALTHY', external_sub: user.google_sub ?? undefined },
      orderBy: { updated_at: 'desc' },
    }),
    prisma.integrationConnection.findFirst({
      where: { user_id: user.id, kind: 'TELEGRAM', status: 'HEALTHY' },
      orderBy: { updated_at: 'desc' },
    }),
    prisma.telegramBinding.findFirst({ where: { user_id: user.id, status: 'ACTIVE' } }),
  ]);

  const identityOk = Boolean(identity && identity.email && user.google_sub === identity.sub);
  const identityReason = identityOk ? undefined : 'Verifiera profilens Google-identitet';
  if (identityReason) blockers.push(identityReason);

  const factsByKey = new Map(snapshot.map((fact) => [fact.canonicalKey, fact]));
  const requiredFacts = ['name', 'email', 'phone', 'city'];
  const presentRequiredFacts = requiredFacts.filter((key) => hasText(factsByKey.get(key)?.value));
  const factsOk = presentRequiredFacts.length === requiredFacts.length;
  const factsReason = factsOk
    ? undefined
    : `Bekräfta ${requiredFacts.filter((key) => !presentRequiredFacts.includes(key)).join(', ')}`;
  if (factsReason) blockers.push(factsReason);

  const experienceRefs = snapshot.filter((fact) => (
    fact.canonicalKey === 'skills'
    || fact.canonicalKey.startsWith('experience_')
    || fact.canonicalKey.startsWith('education_')
  ));
  const expOk = experienceRefs.some((fact) => fact.canonicalKey === 'skills')
    && experienceRefs.some((fact) => fact.canonicalKey.startsWith('experience_') || fact.canonicalKey.startsWith('education_'));
  const expReason = expOk ? undefined : 'Bekräfta minst en erfarenhet eller utbildning och dina viktigaste kompetenser';
  if (expReason) blockers.push(expReason);

  const strategyData = strategyState?.data && typeof strategyState.data === 'object' && !Array.isArray(strategyState.data)
    ? strategyState.data as Record<string, unknown>
    : {};
  const targetRoles = Array.isArray(strategyData.targetRoles)
    ? strategyData.targetRoles.filter(hasText)
    : prefs.queries.filter(hasText);
  const locations = Array.isArray(strategyData.locations)
    ? strategyData.locations.filter(hasText)
    : prefs.locations.filter(hasText);
  const excluded = Array.isArray(strategyData.avoidEmployers)
    ? strategyData.avoidEmployers.filter(hasText)
    : prefs.exclude_keywords.filter(hasText);
  const strategyOk = Boolean(strategyState?.completed && targetRoles.length && locations.length && excluded.length);
  const strategyReason = strategyOk ? undefined : 'Slutför målroller, orter och exempel på jobb/arbetsgivare som ska undvikas';
  if (strategyReason) blockers.push(strategyReason);

  const docOk = Boolean(user.cv_file && user.cv_filename && user.cv_mime && user.cv_text.trim());
  const docReason = docOk ? undefined : 'Ladda upp ett original-CV som kan granskas och bifogas';
  if (docReason) blockers.push(docReason);

  const gmailCredential = gmailConnection ? await gmailCredentialFor(user) : null;
  const gmailScopes = new Set((gmailConnection?.scopes ?? '').split(/[\s,]+/).filter(Boolean));
  const gmailOk = Boolean(
    gmailConnection
    && gmailCredential
    && gmailConnection.external_sub === user.google_sub
    && gmailScopes.has('https://www.googleapis.com/auth/gmail.readonly')
    && gmailScopes.has('https://www.googleapis.com/auth/gmail.send'),
  );
  const gmailReason = gmailOk ? undefined : 'Anslut rätt Gmail-konto med läs- och sändbehörighet';

  const telegramOk = Boolean(telegramConnection && telegramBinding && telegramConnection.external_sub === telegramBinding.chat_id);
  const telegramReason = telegramOk ? undefined : 'Koppla Telegram till just den här profilen';

  const modelKey = apiKey
    ? await readKeychainSecret(OPENROUTER_KEYCHAIN_SERVICE, openRouterKeychainAccount(user.id))
    : null;
  const keyStatus = modelKey ? await getOpenRouterKeyStatus(modelKey) : null;
  const betaKeyOk = Boolean(
    keyStatus
      && !keyStatus.disabled
      && !keyStatus.isFreeTier
      && (keyStatus.limitRemaining === null || keyStatus.limitRemaining > 0),
  );
  const safeCaps = policy.maxDailySubmits <= 3
    && policy.maxConcurrentBrowsers <= 1
    && policy.budgets.dayUsd > 0 && policy.budgets.dayUsd <= 0.03
    && policy.budgets.missionUsd > 0 && policy.budgets.missionUsd <= 0.01
    && policy.budgets.visionUsd > 0 && policy.budgets.visionUsd <= 0.005
    && policy.models.text === MODEL_LOCK.TEXT
    && policy.models.vision === MODEL_LOCK.VISION;
  const baseConsentOk = prefs.external_model_consent_version === OPENROUTER_CONSENT_VERSION
    && prefs.autonomy_policy_version === AUTONOMY_POLICY_VERSION
    && Boolean(modelKey)
    && betaKeyOk
    && safeCaps;
  const policyReason = baseConsentOk
    ? undefined
    : 'Bekräfta OpenRouter-dataskydd, kostnadstak, aktiv betanyckel och aktuell autonomipolicy';
  if (policyReason) blockers.push(policyReason);

  let progress = 0;
  if (identityOk) progress += WEIGHTS.identity;
  if (factsOk) progress += WEIGHTS.verifiedFacts;
  if (expOk) progress += WEIGHTS.experienceSkills;
  if (strategyOk) progress += WEIGHTS.jobStrategy;
  if (docOk) progress += WEIGHTS.documentProfile;
  if (gmailOk) progress += WEIGHTS.gmail;
  if (telegramOk) progress += WEIGHTS.telegram;
  if (baseConsentOk) progress += WEIGHTS.policyConsents;

  const fetchReady = identityOk && factsOk && strategyOk && baseConsentOk;
  const applyPrepareReady = fetchReady && expOk && docOk;
  const emailReady = applyPrepareReady && gmailOk;
  const allRightsConsented = Object.values(policy.consents).every((version) => version === AUTONOMY_POLICY_VERSION);
  const globalPaused = isGlobalPauseActive();
  const autonomyReady = emailReady
    && telegramOk
    && allRightsConsented
    && policy.enabled
    && policy.mode === 'AUTONOMOUS'
    && !policy.paused
    && !globalPaused;

  return {
    profileProgress: Math.min(100, progress),
    capabilities: { fetchReady, applyPrepareReady, emailReady, autonomyReady },
    details: {
      identity: { ok: identityOk, reason: identityReason },
      verifiedFacts: { ok: factsOk, count: snapshot.length, reason: factsReason },
      experienceAndSkills: { ok: expOk, count: experienceRefs.length, reason: expReason },
      jobStrategy: { ok: strategyOk, reason: strategyReason },
      documentProfile: { ok: docOk, reason: docReason },
      gmail: { ok: gmailOk, reason: gmailReason },
      telegram: { ok: telegramOk, reason: telegramReason },
      policyAndConsents: { ok: baseConsentOk, reason: policyReason },
    },
    blockers,
  };
}
