import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";

const MAX_DELAY_MS = 60_000;
const GIVE_UP_AFTER_MS = Duration.toMillis("1 hour");

/** 1s, 2s, 4s ... capped at a minute, then jittered so failed readers do not return together. */
const jittered = (delayMs: number) =>
  Random.nextBetween(0.8, 1).pipe(
    Effect.map((jitter) => Math.round(Math.min(MAX_DELAY_MS, delayMs) * jitter)),
  );

/** Retries without end. */
export const readRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) => jittered(Duration.toMillis(duration))),
);

/**
 * Follows events for the life of the caller's scope. `EventSink.stream` reads the database before
 * it goes live, and one failed read ends it. This opens it again after the last event it passed
 * on, so events committed while it was down still arrive once and no catch-up scan is needed.
 */
export const supervise = (sink: Pick<EventSink.EventSinkV2["Service"], "stream">) => ({
  stream: ({
    afterSequence,
    eventType,
  }: {
    readonly afterSequence: number;
    readonly eventType: OrchestrationV2DomainEvent["type"];
  }): Stream.Stream<OrchestrationV2StoredEvent> =>
    Stream.suspend(() => {
      let cursor = afterSequence;
      return Stream.suspend(() => sink.stream({ afterSequence: cursor, eventType })).pipe(
        Stream.map((stored) => {
          cursor = Math.max(cursor, stored.sequence);
          return stored;
        }),
        Stream.concat(Stream.fail("The event stream ended.")),
        // The cause becomes the typed error, so a defect is retried as well.
        Stream.catchCause((cause) =>
          Stream.fromEffect(
            Effect.logWarning("Orchestrator subscriber stopped; resubscribing", {
              eventType,
              afterSequence: cursor,
              cause,
            }).pipe(Effect.andThen(Effect.fail(cause))),
          ),
        ),
        Stream.retry(readRetry),
        // The schedule never exhausts.
        Stream.orDie,
      );
    }),
});

export interface KeyedRetry<Key> {
  /** Runs `work` after a delay, and again on failure. Work scheduled later for a key replaces it. */
  readonly schedule: <E>(key: Key, work: Effect.Effect<void, E>) => Effect.Effect<void>;
}

/** One background retry loop per key. It gives up after an hour and leaves stored work as it is. */
export const makeKeyedRetry = Effect.fn("SubscriberSupervision.makeKeyedRetry")(function* <Key>(
  message: string,
) {
  const fibers = yield* FiberSet.make<void, never>();
  // The caller's context can hold an open transaction or a command's services.
  const fork = yield* FiberSet.runtime(fibers)();
  // A present key has a loop. Its value is the work still owed, if any.
  const owed = new Map<Key, Effect.Effect<Exit.Exit<void, unknown>> | undefined>();
  const loop = Effect.fn("SubscriberSupervision.retry")(function* (key: Key) {
    const startedAt = yield* Clock.currentTimeMillis;
    for (let attempt = 1; ; attempt++) {
      yield* Effect.sleep(yield* jittered(1_000 * 2 ** Math.min(attempt - 1, 6)));
      const work = owed.get(key) ?? Effect.succeed(Exit.void);
      owed.set(key, undefined);
      const exit = yield* work;
      if (Exit.isFailure(exit)) {
        owed.set(key, owed.get(key) ?? work);
        yield* Effect.logWarning(message, { key, attempt, cause: exit.cause });
      }
      // Work can also succeed by scheduling itself again. Nothing yields between this check and
      // the delete, so newly scheduled work is never dropped.
      const now = yield* Clock.currentTimeMillis;
      const pending = owed.get(key) !== undefined;
      if (pending && now - startedAt < GIVE_UP_AFTER_MS) continue;
      owed.delete(key);
      if (pending) yield* Effect.logError(`${message}; giving up`, { key, attempt });
      return;
    }
  });
  return {
    schedule: (key, work) =>
      Effect.sync(() => {
        const active = owed.has(key);
        owed.set(key, Effect.exit(work));
        if (!active) fork(loop(key));
      }),
  } satisfies KeyedRetry<Key>;
});
