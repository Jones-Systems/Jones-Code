import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

const signOutTimeoutNanos = 75n * 1_000_000_000n;

const signOutTimeout = (instanceId: ProviderInstanceId) =>
  new ProviderSetupError({
    instanceId,
    operation: "logout",
    detail:
      "Sign-out timed out. Completion could not be confirmed. Try again after cleanup finishes. If it stays stuck, restart this environment's server.",
  });

/**
 * Joins owned-session retirement before a controller's native sign-out, for controllers that do
 * not run the shared sign-out worker. A failure or timeout aborts before native sign-out.
 */
export const awaitSignOutRetirement = (
  instanceId: ProviderInstanceId,
  cleanup: { readonly awaitRetirement: Effect.Effect<void, ProviderSetupError> } | undefined,
) =>
  cleanup === undefined
    ? Effect.void
    : cleanup.awaitRetirement.pipe(
        // The caller may hold its sign-out uninterruptible; the deadline must still apply.
        Effect.interruptible,
        Effect.timeoutOrElse({
          duration: Duration.nanos(signOutTimeoutNanos),
          orElse: () => Effect.fail(signOutTimeout(instanceId)),
        }),
      );

export const runProviderSignOut = Effect.fnUntraced(function* <A>(
  instanceId: ProviderInstanceId,
  run: (
    checkDeadline: Effect.Effect<void, ProviderSetupError>,
  ) => Effect.Effect<A, ProviderSetupError>,
) {
  const deadline = (yield* Clock.monotonicTimeNanos) + signOutTimeoutNanos;
  const timeout = signOutTimeout(instanceId);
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
