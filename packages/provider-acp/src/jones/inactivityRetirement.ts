import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

// Scope finalization can be uninterruptible. Bound the join, leaving the captured
// scope (never a replacement) responsible for late process cleanup.
export const retireInactiveRuntime = Effect.fn("Acp.retireInactiveRuntime")(function* (
  scope: Scope.Closeable | undefined,
  exit: Effect.Effect<boolean> | undefined,
) {
  if (!scope) return false;
  const closing = yield* Scope.close(scope, Exit.void).pipe(
    Effect.andThen(exit ?? Effect.succeed(false)),
    Effect.forkDetach({ startImmediately: true }),
  );
  return yield* Fiber.join(closing).pipe(
    Effect.timeout("10 seconds"),
    Effect.catchCause(() => Effect.succeed(false)),
  );
});

// Dispatch only means the client wrote session/prompt. Scope live root output
// to that exact offer, so a prompt-steer cannot inherit an earlier reply.
export function makePromptDeliveryEvidence() {
  const delivered = new WeakSet<Deferred.Deferred<void>>();
  return {
    observeRootOutput(dispatched: Deferred.Deferred<void>, kind: string) {
      if (
        Deferred.isDoneUnsafe(dispatched) &&
        (kind === "agent_message_chunk" ||
          kind === "agent_message" ||
          kind === "agent_thought_chunk" ||
          kind === "agent_thought")
      )
        delivered.add(dispatched);
    },
    confirmed: (dispatched: Deferred.Deferred<void>) => delivered.has(dispatched),
  };
}
