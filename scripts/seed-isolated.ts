/**
 * Seed an isolated validation database with a single synthetic user that has
 * the OpenRouter keychain reference, an apply-account password, the required
 * consent versions, and a small verified fact set for the test portal form.
 *
 * Run with: DATABASE_URL=file:/tmp/.../nexus-v3.db NEXUS_ISOLATED_STATE_DIR=/tmp/... npx tsx scripts/seed-isolated.ts
 */

import { execSync } from 'node:child_process';
import { assertDisposableTestDatabase, assertExampleUser } from '../lib/scenario-runner-safety';

const USER_ID = process.env.USER_ID || 'cf99c52c-dc84-465f-ad06-c757896fd919';
const USER_EMAIL = process.env.USER_EMAIL || 'test@example.com';
const USER_NAME = process.env.USER_NAME || 'Test Candidate';

assertDisposableTestDatabase('seed-isolated');
assertExampleUser(USER_EMAIL, 'seed-isolated');

// Load non-isolated encryption secret from the macOS Keychain only when the
// script is not running in the isolated harness.
async function loadAppEncryptionKey(): Promise<void> {
  if (process.env.NEXUS_ISOLATED_RUNTIME === 'true') return;
  if (process.env.APP_ENCRYPTION_KEY) return;
  try {
    const v = execSync('security find-generic-password -s com.nexus.desktop.secret -a APP_ENCRYPTION_KEY -w 2>/dev/null', { encoding: 'utf-8' }).trim();
    if (v) process.env.APP_ENCRYPTION_KEY = v;
  } catch {
    // not in keychain
  }
}

function preferencesJson() {
  return JSON.stringify({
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
    current_role: 'Software Engineer',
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
    apply_account_email: USER_EMAIL,
    apply_account_auto_create: false,
    portal_account_consent_version: 'nexus-autonomy-v1',
    external_model_consent_version: 'openrouter-redacted-v1',
    autonomy_policy_version: 'nexus-autonomy-v1',
    submit_consent_version: 'nexus-autonomy-v1',
    email_send_consent_version: 'nexus-autonomy-v1',
    cv_upload_consent_version: 'nexus-autonomy-v1',
    terms_consent_version: 'nexus-autonomy-v1',
    autonomy_enabled: true,
    autonomy_paused: false,
    autonomy_mode: 'REVIEW_EACH',
    engine_order: ['playwright', 'stagehand', 'skyvern'],
    source_allow_list: [],
    source_block_list: [],
    apply_phone: '+46701234567',
    apply_profile: {
      firstName: 'Test',
      lastName: 'Candidate',
      name: USER_NAME,
      email: USER_EMAIL,
      phone: '+46701234567',
      address: 'Storgatan 1',
      city: 'Stockholm',
      postal_code: '111 22',
      degree: 'Civilingenjör',
      school: 'KTH',
      graduation_year: '2018',
      employer: 'Nexus Labs',
      role: 'Software Engineer',
      experience_years: '5',
      work_description: 'Building local-first AI agents.',
      skills: 'TypeScript, Node.js, Playwright',
    },
    apply_requests: [],
    apply_engine_stats: {},
    telegram_context: [],
    telegram_chat_id: '',
    telegram_link_code: '',
    telegram_last_digest: '',
    apply_connector_token: '',
    apply_session_needed: [],
    facts: [],
  });
}

const CV_TEXT = 'Test Candidate - Software Engineer\nExperience: 5 years at Nexus Labs.';
const CV_BASE64 = Buffer.from(CV_TEXT).toString('base64');

async function main() {
  await loadAppEncryptionKey();

  if (!process.env.APP_ENCRYPTION_KEY) {
    throw new Error('APP_ENCRYPTION_KEY is required (set explicitly or via keychain in non-isolated runs)');
  }

  // Import everything that can touch the database, keychain or profile state
  // only after the disposable-DB guard has passed.
  const { prisma } = await import('../lib/db');
  const { setOperator } = await import('../lib/tenant');
  const { encryptSecret, maskSecret } = await import('../lib/crypto');
  const { APPLY_ACCOUNT_PASSWORD_PROVIDER } = await import('../lib/apply-account');
  const { upsertCandidateFact } = await import('../lib/profile-memory');
  const { openRouterKeychainRef } = await import('../lib/openrouter');

  setOperator();

  // Ensure keychain-backed portal password for the test portal, but only when
  // not in an isolated runtime. Isolated harnesses generate a temporary local
  // state dir and must not touch the production keychain.
  if (process.env.NEXUS_ISOLATED_RUNTIME !== 'true') {
    const { writeKeychainSecret } = await import('../lib/keychain');
    try {
      await writeKeychainSecret('com.nexus.desktop.portal', `${USER_ID}:localhost:${USER_EMAIL}`, 'password');
    } catch {
      // Already present is fine.
    }
  }

  const user = await prisma.user.upsert({
    where: { id: USER_ID },
    update: {
      email: USER_EMAIL,
      name: USER_NAME,
      cv_text: CV_TEXT,
      cv_filename: 'cv.txt',
      cv_mime: 'text/plain',
      cv_file: CV_BASE64,
      preferences_json: preferencesJson(),
      updated_at: new Date(),
    },
    create: {
      id: USER_ID,
      email: USER_EMAIL,
      name: USER_NAME,
      cv_text: CV_TEXT,
      cv_filename: 'cv.txt',
      cv_mime: 'text/plain',
      cv_file: CV_BASE64,
      preferences_json: preferencesJson(),
    },
  });

  // OpenRouter key is referenced from the keychain; the actual secret stays in Keychain.
  const openRouterRef = openRouterKeychainRef(user.id);
  await prisma.apiKey.upsert({
    where: { id: `${user.id}-openrouter` },
    update: { ciphertext: openRouterRef, masked: maskSecret(openRouterRef), is_active: true },
    create: {
      id: `${user.id}-openrouter`,
      user_id: user.id,
      provider: 'openrouter',
      label: 'OpenRouter',
      ciphertext: openRouterRef,
      masked: maskSecret(openRouterRef),
      is_active: true,
    },
  });

  const applyPassword = 'password';
  await prisma.apiKey.upsert({
    where: { id: `${user.id}-apply-password` },
    update: { ciphertext: encryptSecret(applyPassword), masked: maskSecret(applyPassword), is_active: true },
    create: {
      id: `${user.id}-apply-password`,
      user_id: user.id,
      provider: APPLY_ACCOUNT_PASSWORD_PROVIDER,
      label: 'Apply account password',
      ciphertext: encryptSecret(applyPassword),
      masked: maskSecret(applyPassword),
      is_active: true,
    },
  });

  // Verified candidate facts for the test-portal multi-step form.
  const facts = [
    { key: 'name', value: USER_NAME },
    { key: 'email', value: USER_EMAIL },
    { key: 'phone', value: '+46701234567' },
    { key: 'address', value: 'Storgatan 1' },
    { key: 'city', value: 'Stockholm' },
    { key: 'country', value: 'Sweden' },
    { key: 'postal_code', value: '111 22' },
    { key: 'degree', value: 'Civilingenjör' },
    { key: 'school', value: 'KTH' },
    { key: 'graduation_year', value: '2018' },
    { key: 'employer', value: 'Nexus Labs' },
    { key: 'role', value: 'Software Engineer' },
    { key: 'experience_years', value: '5' },
    { key: 'work_description', value: 'Building local-first AI agents.' },
    { key: 'skills', value: 'TypeScript, Node.js, Playwright' },
  ];

  for (const f of facts) {
    await upsertCandidateFact({
      userId: user.id,
      key: f.key,
      value: { text: f.value },
      source: 'onboarding_manual',
      verified: true,
      confidence: 1,
    });
  }

  console.log(`Seeded user ${user.id} with ${facts.length} facts`);
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
