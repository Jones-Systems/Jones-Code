import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

/** A source that has held its permit this long while ticks were dropped is reported. */
export const SOURCE_BUSY_WARNING_MS = 15_000;
/** While a source stays busy the warning repeats no more often than this. */
const SOURCE_BUSY_REPEAT_MS = 60_000;
/** One scheduler sleep that took this long on the wall clock was a suspend, a stall or a clock change. */
export const CLOCK_JUMP_ELAPSED_MS = 15_000;

export interface ClockJump {
  readonly elapsedMs: number;
  readonly expectedMs: number;
  /** Wall time beyond the sleep; negative when the wall clock moved backwards. */
  readonly driftMs: number;
}

/**
 * Compares the wall clock across one scheduler sleep. A system suspend leaves the timer's
 * monotonic sleep short while the wall clock moves on, so the elapsed wall time exposes it.
 */
export const detectClockJump = (
  sleptFromMs: number,
  sleptToMs: number,
  expectedMs: number,
): ClockJump | undefined => {
  const elapsedMs = sleptToMs - sleptFromMs;
  return elapsedMs > CLOCK_JUMP_ELAPSED_MS || elapsedMs < 0
    ? { elapsedMs, expectedMs, driftMs: elapsedMs - expectedMs }
    : undefined;
};

/**
 * Reports a source whose scan has not finished while ticks keep arriving. The scheduler drops
 * a tick it cannot admit, so a long-held permit is otherwise invisible until work is late.
 */
export const makeSourceHealth = (source: string) => {
  let busySinceMs: number | undefined;
  let droppedTicks = 0;
  let warnedAtMs: number | undefined;
  return {
    /** Wrap the work run under the source's permit. */
    holding: <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        busySinceMs = now;
        droppedTicks = 0;
        warnedAtMs = undefined;
        return work;
      }).pipe(
        Effect.ensuring(
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            warnedAtMs === undefined
              ? Effect.void
              : Effect.logInfo("scheduler.source-recovered", {
                  source,
                  busyMs: now - (busySinceMs ?? now),
                  droppedTicks,
                }),
          ),
        ),
      ),
    /** Record a tick the source's permit refused. */
    dropped: Effect.flatMap(Clock.currentTimeMillis, (now) => {
      droppedTicks += 1;
      const busyMs = now - (busySinceMs ?? now);
      if (
        busyMs < SOURCE_BUSY_WARNING_MS ||
        (warnedAtMs !== undefined && now - warnedAtMs < SOURCE_BUSY_REPEAT_MS)
      ) {
        return Effect.void;
      }
      warnedAtMs = now;
      return Effect.logWarning("scheduler.source-busy", { source, busyMs, droppedTicks });
    }),
  };
};
