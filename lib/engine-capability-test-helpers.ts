import { issueEngineCapability, encodeCapability, STAGEHAND_PILOT_VERSION, SKYVERN_PILOT_VERSION } from './engine-capability';
import type { EngineCapability } from './engine-capability';

const DEFAULT_USER_ID = 'test-user';
const DEFAULT_CONSENT_VERSION = 'nexus-autonomy-v1';

/**
 * Issue a Stagehand test capability bound to the supplied task context.
 * The caller is responsible for ensuring NEXUS_CAPABILITY_PRIVATE_KEY is set.
 */
export function issueTestStagehandCapability(overrides: Partial<Omit<EngineCapability, 'signature' | 'jti' | 'issuedAt'>> = {}): string {
  const cap = issueEngineCapability({
    userId: DEFAULT_USER_ID,
    releaseId: process.env.NEXUS_RELEASE_ID ?? 'nexus-local',
    consentVersion: DEFAULT_CONSENT_VERSION,
    engine: 'stagehand',
    policyVersion: STAGEHAND_PILOT_VERSION,
    expiresAt: new Date(Date.now() + 60 * 1000).toISOString(),
    ...overrides,
  });
  return encodeCapability(cap);
}

/**
 * Issue a Skyvern test capability bound to the supplied task context.
 */
export function issueTestSkyvernCapability(overrides: Partial<Omit<EngineCapability, 'signature' | 'jti' | 'issuedAt'>> = {}): string {
  const cap = issueEngineCapability({
    userId: DEFAULT_USER_ID,
    releaseId: process.env.NEXUS_RELEASE_ID ?? 'nexus-local',
    consentVersion: DEFAULT_CONSENT_VERSION,
    engine: 'skyvern',
    policyVersion: SKYVERN_PILOT_VERSION,
    expiresAt: new Date(Date.now() + 60 * 1000).toISOString(),
    ...overrides,
  });
  return encodeCapability(cap);
}
