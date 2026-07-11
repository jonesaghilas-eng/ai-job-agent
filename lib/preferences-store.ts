import { prisma } from './db';
import { parsePreferences, type Preferences } from './preferences';

const MAX_ATTEMPTS = 20;

/**
 * Atomically mutate preferences stored as JSON. The compare-and-swap prevents
 * concurrent Telegram, worker and profile updates from silently replacing one
 * another with an older snapshot.
 */
export async function mutatePreferences(
  userId: string,
  mutate: (current: Preferences) => Preferences,
): Promise<Preferences> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { preferences_json: true },
    });
    const next = mutate(parsePreferences(row.preferences_json));
    const result = await prisma.user.updateMany({
      where: { id: userId, preferences_json: row.preferences_json },
      data: { preferences_json: JSON.stringify(next) },
    });
    if (result.count === 1) return next;
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, (attempt + 1) * 3)));
  }
  throw new Error('Preferences changed repeatedly; retry the operation');
}
