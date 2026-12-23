import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import { backoffDelayMillis } from "./shared.ts";

export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.forever.pipe(
        // Jitter after capping so old followers do not synchronize at five minutes.
        Schedule.modifyDelay(({ attempt }) =>
          Random.nextBetween(0.8, 1).pipe(
            Effect.map((jitter) => Math.round(backoffDelayMillis(attempt, 1) * jitter)),
          ),
        ),
      ),
  },
);

/**
 * Spaces Stop attempts to one linked environment across tasks and follower
 * activations, one at a time: a failure defers the next by the shared backoff and
 * a confirmed Stop clears it. Waiting never settles the Stop; it stays owed.
 */
export const makeStopContactGate = Effect.sync(() => {
  const environments = new Map<
    string,
    { failures: number; nextAt: number; readonly permit: Semaphore.Semaphore }
  >();
  const entry = (environmentId: string) => {
    let state = environments.get(environmentId);
    if (state === undefined) {
      state = { failures: 0, nextAt: 0, permit: Semaphore.makeUnsafe(1) };
      environments.set(environmentId, state);
    }
    return state;
  };
  const guard = <A, E, R>(
    environmentId: string,
    attempt: Effect.Effect<A, E, R>,
    confirmed: (value: A) => boolean,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const state = entry(environmentId);
      return state.permit.withPermits(1)(
        Effect.gen(function* () {
          const wait = state.nextAt - (yield* Clock.currentTimeMillis);
          if (wait > 0) yield* Effect.sleep(wait);
          return yield* attempt.pipe(
            Effect.onExit((exit) => {
              if (exit._tag === "Success") {
                if (!confirmed(exit.value)) return Effect.void;
                return Effect.sync(() => {
                  state.failures = 0;
                  state.nextAt = 0;
                });
              }
              // Shutdown and a follower replaced mid-attempt say nothing about the peer.
              if (Cause.hasInterruptsOnly(exit.cause)) return Effect.void;
              return Effect.gen(function* () {
                const jitter = yield* Random.nextBetween(0.8, 1);
                state.failures += 1;
                state.nextAt =
                  (yield* Clock.currentTimeMillis) +
                  Math.round(backoffDelayMillis(state.failures, 1) * jitter);
              });
            }),
          );
        }),
      );
    });
  return { guard } as const;
});
