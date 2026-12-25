const MINUTE_MS = 60_000;
const ROTATE_QUIET_MS = 30 * MINUTE_MS;
const ROTATE_CONTEXT_TOKENS = 100_000;
const ROTATE_COMPLETED_RUNS = 3;
const ROTATE_AGE_MS = 24 * 60 * MINUTE_MS;
export const ROTATION_COOLDOWN_MS = 15 * MINUTE_MS;

/** A healthy Dispatcher rotates only between conversations, once it is large or well used and old. */
export function rotationIsDue(input: {
  readonly now: number;
  readonly threadCreatedAt: number;
  readonly completedRuns: number;
  readonly lastCompletedAt: number | null;
  readonly usedTokens: number | null;
}): boolean {
  return (
    input.lastCompletedAt !== null &&
    input.now - input.lastCompletedAt >= ROTATE_QUIET_MS &&
    ((input.usedTokens !== null && input.usedTokens >= ROTATE_CONTEXT_TOKENS) ||
      (input.completedRuns >= ROTATE_COMPLETED_RUNS &&
        input.now - input.threadCreatedAt >= ROTATE_AGE_MS))
  );
}

/** Late provider events and in-thread failover settle within this time of a failure. */
const RECOVERY_SETTLE_MS = 10_000;
/** The wait after a failure before each recovery of one chain. Its length is the cap. */
const RECOVERY_DELAYS_MS = [
  RECOVERY_SETTLE_MS,
  2 * MINUTE_MS,
  10 * MINUTE_MS,
  30 * MINUTE_MS,
  120 * MINUTE_MS,
] as const;
/** A first recovery that has not finished by now is reported instead of kept quiet. */
const RECOVERY_QUIET_MS = 2 * MINUTE_MS;
/** How long to wait before looking again for a usable account. A fresh check starts each provider. */
export const ACCOUNT_CHECK_INTERVAL_MS = 5 * MINUTE_MS;
/** A request older than this is shown, not sent: its owner has likely moved on. */
export const REPLAY_MAX_AGE_MS = 24 * 60 * MINUTE_MS;

/** When recovery `attempt` (from 1) may start, or null once the chain has used every attempt. */
export function recoveryDueAt(attempt: number, failedAt: number): number | null {
  const delay = RECOVERY_DELAYS_MS[attempt - 1];
  return delay === undefined ? null : failedAt + delay;
}

/** `recovering` is expected to end within moments, so nobody needs to hear about it yet. */
export function recoveryState(input: {
  readonly attempt: number;
  readonly failedAt: number;
  readonly now: number;
}): "recovering" | "waiting" | "stopped" {
  if (recoveryDueAt(input.attempt, input.failedAt) === null) return "stopped";
  return input.attempt === 1 && input.now - input.failedAt < RECOVERY_QUIET_MS
    ? "recovering"
    : "waiting";
}
