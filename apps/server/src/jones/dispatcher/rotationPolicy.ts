const ROTATE_CONTEXT_TOKENS = 100_000;
const ROTATE_AGE_MS = 24 * 60 * 60 * 1000;
export const ROTATION_COOLDOWN_MS = 15 * 60 * 1000;

export function rotationIsDue(input: {
  readonly now: number;
  readonly threadCreatedAt: number;
  readonly completedRun: boolean;
  readonly usedTokens: number | null;
}): boolean {
  return (
    input.completedRun &&
    ((input.usedTokens !== null && input.usedTokens >= ROTATE_CONTEXT_TOKENS) ||
      input.now - input.threadCreatedAt >= ROTATE_AGE_MS)
  );
}
