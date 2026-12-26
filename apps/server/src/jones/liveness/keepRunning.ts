import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import * as ReactorRegistry from "./ReactorRegistry.ts";

/**
 * Runs `loop` for as long as the caller's scope lives, starting it again with a logged reason
 * whenever it ends. Only closing the scope stops it, so an interrupt the loop inherits from work it
 * shares with other fibers costs it one run.
 *
 * It starts at once. Pass `forkParked` as `fork` to hold it until the server activates.
 */
export const keepRunning = Effect.fn("Liveness.keepRunning")(function* <E, R>(
  name: string,
  loop: Effect.Effect<unknown, E, R>,
  fork: ReactorRegistry.ReactorForker = (supervisor) =>
    Effect.asVoid(Effect.forkScoped(supervisor)),
): Effect.fn.Return<void, never, Scope.Scope | R> {
  const registry = yield* ReactorRegistry.make({ fork });
  yield* registry
    .fork(
      {
        id: ReactorRegistry.ReactorId.make(name),
        serves: [],
        mode: "event",
        // Quiet is healthy for these loops, and nothing reads this registry's beats.
        beatEveryMs: 24 * 60 * 60 * 1_000,
        restart: "supervised",
      },
      loop,
    )
    .pipe(Effect.orDie);
});
