export const LOCAL_MODE = process.env.NEXUS_LOCAL_MODE === 'true';

function requireLocalEnv(name: string): string {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(
      `Missing required environment variable: ${name}. Set it in .env.local or via the macOS launchd environment.`,
    );
  }
  return value.trim();
}

export const LOCAL_USER_EMAIL = requireLocalEnv('NEXUS_LOCAL_USER_EMAIL').toLowerCase();
export const LOCAL_USER_NAME = requireLocalEnv('NEXUS_LOCAL_USER_NAME');
