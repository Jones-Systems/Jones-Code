import { AttentionInboxError } from "@t3tools/contracts/jones/attentionInbox";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import { backoffDelayMillis } from "../remoteDelegation/shared.ts";

/** How long a caller waits for a read before it goes on without it. */
export const READ_WAIT = Duration.seconds(5);
/** When a read is asked to stop. It then ends at its next statement boundary. */
export const READ_LIMIT = Duration.seconds(60);
/** A read this slow is too costly to repeat every refresh interval. */
export const SLOW_READ_MILLIS = 1_000;
/** The longest a waiting approval can stay unread because of earlier slow or failed reads. */
export const MAX_REFRESH_DELAY_MILLIS = 15_000;

/** The pause after consecutive slow or failed reads: 4, 8, then 15 seconds. */
export const refreshDelayMillis = (troubled: number): number =>
  Math.min(MAX_REFRESH_DELAY_MILLIS, backoffDelayMillis(troubled + 1, 1));

/**
 * - `explicit`: someone asked. Always tries, and fails when it gets no answer in time.
 * - `changed`: the data is known to have changed. Tries, else keeps the last value.
 * - `periodic`: a routine refresh. Waits out the pause, else keeps the last value.
 */
export type ReadMode = "explicit" | "changed" | "periodic";

type Outcome<A> = { readonly _tag: "ok"; readonly value: A } | { readonly _tag: "retry" };

interface InFlight<A> {
  readonly startedAt: number;
  readonly done: Deferred.Deferred<Outcome<A>, AttentionInboxError>;
}

/**
 * Shares one read between all callers and never runs two at once. A SQLite statement that has
 * started cannot be interrupted, so a caller's timeout only stops the waiting: the read keeps its
 * place until it really ends, and a late result is still used. The reader pool's own watchdog
 * ends a statement that hangs.
 */
export const makeGuardedRead = Effect.fnUntraced(function* <A>(options: {
  readonly name: string;
  readonly read: Effect.Effect<A, AttentionInboxError>;
  /** A value younger than this is returned without a read. */
  readonly minAgeMillis: number;
}) {
  const unavailable = () => new AttentionInboxError({ code: "storage_unavailable" });
  let latest: { readonly value: A; readonly readAt: number } | undefined;
  let inFlight: InFlight<A> | undefined;
  let stopReading = () => {};
  let troubled = 0;
  let pausedUntil = Number.NEGATIVE_INFINITY;

  yield* Effect.addFinalizer(() => Effect.sync(() => stopReading()));

  const settle = Effect.fnUntraced(function* (
    current: InFlight<A>,
    exit: Exit.Exit<A, AttentionInboxError>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const durationMs = now - current.startedAt;
    inFlight = undefined;
    const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
    if (Exit.isSuccess(exit)) latest = { value: exit.value, readAt: now };
    if (Exit.isSuccess(exit) && durationMs < SLOW_READ_MILLIS) {
      troubled = 0;
      pausedUntil = Number.NEGATIVE_INFINITY;
    } else if (!interrupted || durationMs >= SLOW_READ_MILLIS) {
      // A quickly abandoned read says nothing about the database. A slow one does, and the reader
      // pool's watchdog also ends a hung statement by interrupting it.
      troubled += 1;
      pausedUntil = now + refreshDelayMillis(troubled);
    }
    yield* Deferred.done(
      current.done,
      // Whoever still waits for an interrupted read starts another.
      interrupted
        ? Exit.succeed<Outcome<A>>({ _tag: "retry" })
        : Exit.map(exit, (value): Outcome<A> => ({ _tag: "ok", value })),
    );
    // Once for each run of slow or failed reads.
    if (troubled === 1 && pausedUntil > now)
      yield* Effect.logWarning("Attention inbox refresh is slow or failing; refreshing less", {
        read: options.name,
        durationMs,
        failed: Exit.isFailure(exit),
      });
  });

  const get = (mode: ReadMode): Effect.Effect<A, AttentionInboxError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        // No yield between this check and claiming `inFlight`, so two callers cannot both start.
        const joined = inFlight;
        if (latest !== undefined) {
          if (now - latest.readAt < options.minAgeMillis) return latest.value;
          const overdue =
            joined !== undefined && now - joined.startedAt >= Duration.toMillis(READ_WAIT);
          if (mode !== "explicit" && overdue) return latest.value;
          if (mode === "periodic" && joined === undefined && now < pausedUntil) return latest.value;
        }
        const current = joined ?? { startedAt: now, done: Deferred.makeUnsafe() };
        let wait = Deferred.await(current.done).pipe(Effect.timeoutOption(READ_WAIT), restore);
        if (joined === undefined) {
          inFlight = current;
          const fiber = yield* options.read.pipe(
            Effect.timeoutOrElse({
              duration: READ_LIMIT,
              orElse: () => Effect.fail(unavailable()),
            }),
            Effect.onExit((exit) => settle(current, exit)),
            // Started at once, so an early interruption cannot skip `settle`.
            Effect.forkDetach({ startImmediately: true }),
          );
          const stop = () => fiber.interruptUnsafe();
          stopReading = stop;
          // Ask the read to stop without waiting for a statement that cannot.
          wait = wait.pipe(Effect.onInterrupt(() => Effect.sync(stop)));
        }
        const outcome = yield* Effect.exit(wait);
        if (Exit.isSuccess(outcome) && Option.isSome(outcome.value)) {
          if (outcome.value.value._tag === "retry") return yield* restore(get(mode));
          return outcome.value.value.value;
        }
        if (Exit.isFailure(outcome) && Cause.hasInterrupts(outcome.cause))
          return yield* Effect.failCause(outcome.cause);
        if (mode !== "explicit" && latest !== undefined) return latest.value;
        return yield* unavailable();
      }),
    );

  return get;
});
