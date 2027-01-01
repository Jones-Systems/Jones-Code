import * as Requests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { isTransientLocalStorageFailure } from "./AcceptedTerminalRecovery.ts";

export const makeClaudeWakeRead = Effect.fn("ClaudeWakeRead.make")(function* () {
  const requests = yield* Requests.ProviderContinuationRequests;
  // The adapter offers one object per latch. Requeue that same object until the read succeeds.
  const delays = new WeakMap<Requests.ProviderContinuationRequest, number>();

  return Effect.fn("ClaudeWakeRead.read")(function* <A, E, R>(
    request: Requests.ProviderContinuationRequest,
    read: Effect.Effect<A, E, R>,
  ) {
    const guard = request.dispatchIfCurrent;
    if (
      request.driver !== "claudeAgent" ||
      request.delegatedCompletion !== undefined ||
      request.delivery === "message_text" ||
      guard === undefined
    )
      return yield* read;

    // Only this read is safe to repeat. A dispatch failure can mean a lost reply after commit.
    return yield* read.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterrupts(cause) || !isTransientLocalStorageFailure(cause)) {
          return Effect.failCause(cause);
        }
        const delay = delays.get(request) ?? 100;
        delays.set(request, Math.min(delay * 2, 5_000));
        // Keep waiting tools attached while the per-thread runner is free. The service checks
        // the latch again after the next read, immediately before dispatch.
        return Effect.acquireUseRelease(
          Effect.sync(() => requests.track?.(request.threadId)),
          () => Effect.sleep(delay).pipe(Effect.andThen(() => guard(requests.offer(request)))),
          (settle) => Effect.sync(() => settle?.()),
        ).pipe(Effect.forkScoped({ startImmediately: true }), Effect.asVoid);
      }),
    );
  });
});
