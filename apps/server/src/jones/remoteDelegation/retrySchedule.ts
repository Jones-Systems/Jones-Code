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
 * activations, one at a time. A new Stop can contact the peer immediately.
 * Retries share the backoff, which a confirmed Stop clears.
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
    firstAttempt: () => boolean = () => false,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const state = entry(environmentId);
      const contact = attempt.pipe(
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
      const checked = state.permit.withPermits(1)(
        Effect.gen(function* () {
          const wait = state.nextAt - (yield* Clock.currentTimeMillis);
          if (!firstAttempt() && wait > 0) return { kind: "wait", wait } as const;
          return { kind: "contact", value: yield* contact } as const;
        }),
      );
      return Effect.gen(function* () {
        for (;;) {
          const result = yield* checked;
          if (result.kind === "contact") return result.value;
          yield* Effect.sleep(result.wait);
        }
      });
    });
  return { guard } as const;
});
