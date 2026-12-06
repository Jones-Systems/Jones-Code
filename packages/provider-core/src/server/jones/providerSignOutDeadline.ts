import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

const signOutTimeoutNanos = 75n * 1_000_000_000n;

export const runProviderSignOut = Effect.fnUntraced(function* <A>(
  instanceId: ProviderInstanceId,
  run: (
    checkDeadline: Effect.Effect<void, ProviderSetupError>,
  ) => Effect.Effect<A, ProviderSetupError>,
) {
  const deadline = (yield* Clock.monotonicTimeNanos) + signOutTimeoutNanos;
  const timeout = new ProviderSetupError({
    instanceId,
    operation: "logout",
    detail:
      "Sign-out timed out. Completion could not be confirmed. Try again after cleanup finishes. If it stays stuck, restart this environment's server.",
  });
  let expired = false;
  const checkDeadline = Clock.monotonicTimeNanos.pipe(
    Effect.flatMap((now) => (expired || now >= deadline ? Effect.fail(timeout) : Effect.void)),
  );
  // Wait on the observer so an uninterruptible finalizer cannot extend the request deadline.
  const worker = yield* run(checkDeadline).pipe(Effect.forkDetach({ startImmediately: true }));
  const remaining = deadline - (yield* Clock.monotonicTimeNanos);
  const outcome = yield* Fiber.await(worker).pipe(
    Effect.timeoutOption(Duration.nanos(remaining > 0n ? remaining : 0n)),
  );
  expired = Option.isNone(outcome);
  return {
    result: Option.getOrElse(outcome, () => Exit.fail(timeout)),
    worker,
  };
});
