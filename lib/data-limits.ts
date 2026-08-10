/**
 * Central persistence and worker-payload limits.
 *
 * These are deliberately generous for a real candidate profile, but finite so
 * a broken portal, repeated Telegram payload, or compromised local renderer
 * cannot grow SQLite rows and browser/model context without bound.
 */
export const DATA_LIMITS = Object.freeze({
  candidateFactsPerUser: 2_000,
  candidateAnswersPerUser: 2_000,
  revisionsPerMemoryItem: 128,
  aliasesPerItem: 24,
  aliasChars: 160,
  questionChars: 1_000,
  sourceChars: 120,
  memoryJsonBytes: 16 * 1024,
  waitpointPromptBytes: 64 * 1024,
  waitpointAnswers: 30,
  waitpointLabelChars: 200,
  waitpointAnswerChars: 2_000,
  waitpointFilledItems: 200,
  waitpointMissingItems: 100,
  waitpointStageItems: 50,
  transientAnswersPerTask: 30,
  applyProfileFields: 300,
  profileKeyChars: 120,
  profileValueChars: 4_000,
  stringArrayItems: 200,
  stringArrayItemChars: 500,
});

export class DataLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataLimitError';
  }
}

export function utf8JsonBytes(value: unknown): number {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new DataLimitError('value is not JSON serializable');
  }
  if (serialized === undefined) throw new DataLimitError('value is not JSON serializable');
  return Buffer.byteLength(serialized, 'utf8');
}

export function assertJsonLimit(value: unknown, maxBytes: number, label: string): void {
  if (utf8JsonBytes(value) > maxBytes) {
    throw new DataLimitError(`${label} exceeds ${maxBytes} bytes`);
  }
}

export function boundedAliases(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const aliases: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const clean = value.trim().slice(0, DATA_LIMITS.aliasChars);
    const normalized = clean.toLocaleLowerCase('sv-SE');
    if (!clean || seen.has(normalized)) continue;
    seen.add(normalized);
    aliases.push(clean);
    if (aliases.length >= DATA_LIMITS.aliasesPerItem) break;
  }
  return aliases;
}

export function boundedStringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    if (typeof rawValue !== 'string') continue;
    const key = rawKey.trim().slice(0, DATA_LIMITS.profileKeyChars);
    if (!key || Object.prototype.hasOwnProperty.call(out, key)) continue;
    out[key] = rawValue.trim().slice(0, DATA_LIMITS.profileValueChars);
    if (Object.keys(out).length >= DATA_LIMITS.applyProfileFields) break;
  }
  return out;
}
