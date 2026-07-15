import path from 'node:path';

export function requireLiveDatabaseTestOptIn(scriptName: string, databaseUrl: string): void {
  const normalized = path.normalize(databaseUrl.replace(/^file:/, ''));
  const isProductionLocalDb = normalized.endsWith(path.normalize('.nexus-data/nexus-v3.db'));
  if (isProductionLocalDb && process.env.NEXUS_ALLOW_LIVE_DB_TESTS !== '1') {
    throw new Error(
      `${scriptName} targets the live Nexus database. ` +
      'Set NEXUS_ALLOW_LIVE_DB_TESTS=1 only for an intentional, backed-up pilot run.',
    );
  }
}
