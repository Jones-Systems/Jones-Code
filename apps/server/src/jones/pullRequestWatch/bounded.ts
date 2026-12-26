import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

/** How long a caller being shut down lets its work clean up before leaving it behind. */
const SHUTDOWN_GRACE = "5 seconds";

/**
 * Runs `effect` for at most `limit`; none means it was given up on. `Effect.timeout` waits for the
 * work it interrupts to finish stopping, so work that cannot stop holds its caller, and any permit
 * the caller has, past the limit. This leaves such work behind instead.
 */
export const bounded = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  limit: Duration.Input,
): Effect.Effect<Option.Option<A>, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(Effect.forkDetach(effect, { startImmediately: true }), (fiber) =>
      restore(Fiber.join(fiber).pipe(Effect.timeoutOption(limit))).pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (fiber.pollUnsafe() !== undefined) return Effect.void;
            fiber.interruptUnsafe();
            return Exit.isSuccess(exit)
              ? Effect.void
              : Fiber.await(fiber).pipe(Effect.timeoutOption(SHUTDOWN_GRACE), Effect.asVoid);
          }),
        ),
      ),
    ),
  );
