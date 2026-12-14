import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

const TICK_MS = 30_000;
const TOLERANCE_MS = 10_000;

// One reset per watch (Claude keeps this across restarts within a phase). Repeated
// starvation of the event loop must eventually consume the silence budget.
export interface WakeBudget {
  used: boolean;
}

export const sleepSilenceTick = Effect.fnUntraced(function* (
  remainingMs: number,
  budget: WakeBudget,
  sleep: (ms: number) => Effect.Effect<void> = (ms) => Effect.sleep(ms),
) {
  const clock = yield* Clock.Clock;
  const requested = Math.min(TICK_MS, remainingMs);
  const wall = clock.currentTimeMillisUnsafe();
  const mono = clock.monotonicTimeNanosUnsafe();
  yield* sleep(requested);
  const elapsed = Number(clock.monotonicTimeNanosUnsafe() - mono) / 1_000_000;
  const wallElapsed = clock.currentTimeMillisUnsafe() - wall;
  if (budget.used || (elapsed - requested <= TOLERANCE_MS && wallElapsed - elapsed <= TOLERANCE_MS))
    return false;
  budget.used = true;
  return true;
});
