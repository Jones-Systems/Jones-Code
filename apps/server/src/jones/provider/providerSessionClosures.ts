import type { ProviderSessionId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

import { PROVIDER_SCOPE_CLOSE_TIMEOUT_MS } from "../cloud/shutdownBudget.ts";

export function makeProviderSessionClosures(beforeWait: Effect.Effect<void>) {
  const closures = new WeakMap<
    Scope.Closeable,
    { completion: Deferred.Deferred<Exit.Exit<void>>; started: boolean }
  >();
  const getClosure = (scope: Scope.Closeable) => {
    const existing = closures.get(scope);
    if (existing !== undefined) return existing;
    const closure = { completion: Deferred.makeUnsafe<Exit.Exit<void>>(), started: false };
    closures.set(scope, closure);
    return closure;
  };
  const start = (scope: Scope.Closeable, close: Effect.Effect<void>) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const closure = getClosure(scope);
        if (!closure.started) {
          closure.started = true;
          yield* close.pipe(
            Effect.exit,
            Effect.flatMap((exit) => Deferred.succeed(closure.completion, exit)),
            Effect.forkDetach({ startImmediately: true }),
          );
        }
        return closure.completion;
      }),
    );

  return {
    start,
    awaitClosed: (scope: Scope.Closeable) =>
      Effect.suspend(() => Deferred.await(getClosure(scope).completion)).pipe(Effect.flatten),
    closeWithin: Effect.fnUntraced(function* (
      scope: Scope.Closeable,
      close: Effect.Effect<void>,
      annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
      awaitRetirement?: boolean,
    ) {
      const completion = yield* start(scope, close);
      yield* beforeWait;
      const result = yield* Deferred.await(completion).pipe(
        Effect.timeoutOption(PROVIDER_SCOPE_CLOSE_TIMEOUT_MS),
      );
      if (Option.isSome(result)) return result;
      yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
        ...annotations,
        timeoutMs: PROVIDER_SCOPE_CLOSE_TIMEOUT_MS,
      });
      // Scope.close returns immediately once closing starts. Join the original close instead.
      if (awaitRetirement) return Option.some(yield* Deferred.await(completion));
      yield* Deferred.await(completion).pipe(
        Effect.flatMap((exit) =>
          Exit.isFailure(exit)
            ? Effect.logWarning("orchestration-v2.provider-session-scope-close-failed", {
                ...annotations,
                cause: exit.cause,
              })
            : Effect.logInfo(
                "orchestration-v2.provider-session-scope-close-completed-late",
                annotations,
              ),
        ),
        Effect.forkDetach,
      );
      return result;
    }),
  };
}
