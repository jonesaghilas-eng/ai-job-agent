import { decryptSecret, encryptSecret } from '../crypto';
import { DATA_LIMITS } from '../data-limits';

export type SealedTransientAnswer = {
  label: string;
  ciphertext: string;
  transient: true;
};

export function sealTransientAnswer(label: string, value: string): SealedTransientAnswer {
  return {
    label: label.trim().slice(0, DATA_LIMITS.waitpointLabelChars),
    ciphertext: encryptSecret(value.trim().slice(0, DATA_LIMITS.waitpointAnswerChars)),
    transient: true,
  };
}

export function openTaskBoundTransientAnswers(args: {
  prompt: unknown;
  resolution: unknown;
  taskId: string;
  attemptCount: number;
}): { values: Record<string, string>; labels: string[] } | null {
  const prompt = args.prompt && typeof args.prompt === 'object' && !Array.isArray(args.prompt)
    ? args.prompt as Record<string, unknown>
    : {};
  if (
    prompt.taskId !== args.taskId ||
    prompt.resumeAttemptCount !== args.attemptCount ||
    prompt.resumeAttemptKey !== `${args.taskId}:${args.attemptCount}`
  ) {
    return null;
  }

  const resolution =
    args.resolution && typeof args.resolution === 'object' && !Array.isArray(args.resolution)
      ? args.resolution as Record<string, unknown>
      : {};
  const answers = Array.isArray(resolution.answers) ? resolution.answers : [];
  const values: Record<string, string> = {};
  const labels: string[] = [];
  for (const item of answers.slice(0, DATA_LIMITS.transientAnswersPerTask)) {
    if (!item || typeof item !== 'object') continue;
    const answer = item as Partial<SealedTransientAnswer> & { value?: unknown };
    // Legacy plaintext state fails closed.
    if (
      answer.transient !== true ||
      typeof answer.label !== 'string' ||
      typeof answer.ciphertext !== 'string' ||
      typeof answer.value === 'string'
    ) {
      continue;
    }
    let value = '';
    try {
      value = decryptSecret(answer.ciphertext).trim();
    } catch {
      continue;
    }
    const key = answer.label
      .toLowerCase()
      .replace(/[^a-z0-9åäö]+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 60);
    if (!key || !value) continue;
    if (Object.keys(values).length >= DATA_LIMITS.transientAnswersPerTask) break;
    values[key] = value.slice(0, DATA_LIMITS.waitpointAnswerChars);
    labels.push(answer.label);
  }
  return { values, labels };
}
