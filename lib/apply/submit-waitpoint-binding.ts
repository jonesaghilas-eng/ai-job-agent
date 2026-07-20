type SubmitAttemptBinding = {
  taskId: string;
  attemptCount: number;
  cancelEpoch: number;
};

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function submitAttemptKey(binding: SubmitAttemptBinding): string {
  return `${binding.taskId}:${binding.attemptCount}:${binding.cancelEpoch}`;
}

export function hasExactSubmitAttemptBinding(
  promptValue: unknown,
  binding: SubmitAttemptBinding,
): boolean {
  const prompt = recordValue(promptValue);
  return prompt.taskId === binding.taskId
    && prompt.attemptCount === binding.attemptCount
    && prompt.cancelEpoch === binding.cancelEpoch
    && prompt.attemptKey === submitAttemptKey(binding);
}

/**
 * A resolved CONFIRM_SUBMIT row is a durable user/run preauthorization, not a
 * browser capability. Bind it to the newly claimed attempt before it can be
 * exchanged for the short-lived, one-use FINAL_SUBMIT grant.
 *
 * An authorization already bound to another attempt is deliberately left
 * untouched. Cancellation/retry therefore cannot silently recycle an old
 * human confirmation.
 */
export function bindResolvedSubmitPreauthorization(
  promptValue: unknown,
  resolutionValue: unknown,
  binding: SubmitAttemptBinding,
): Record<string, unknown> | null {
  const resolution = recordValue(resolutionValue);
  if (resolution.confirmed !== true) return null;

  const prompt = recordValue(promptValue);
  const bindingKeys = ['taskId', 'attemptCount', 'cancelEpoch', 'attemptKey'];
  const alreadyBound = bindingKeys.some((key) => prompt[key] !== null && prompt[key] !== undefined);
  if (alreadyBound) {
    return hasExactSubmitAttemptBinding(prompt, binding) ? prompt : null;
  }

  return {
    ...prompt,
    taskId: binding.taskId,
    attemptCount: binding.attemptCount,
    cancelEpoch: binding.cancelEpoch,
    attemptKey: submitAttemptKey(binding),
    boundAt: new Date().toISOString(),
  };
}
