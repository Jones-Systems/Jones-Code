import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

export interface CredentialAccessScope {
  readonly scope: Scope.Closeable;
  /** Every caller joins the first close and observes its result, including a finalizer failure. */
  readonly close: Effect.Effect<void>;
}

/**
 * Opens a child scope for work that holds provider credentials. The parent joins the child's
 * first close instead of finding it already closed. A failed startup closes the child itself,
 * so a finalizer failure there also fails the parent's close and keeps retirement unproven.
 */
export const makeCredentialAccessScope = Effect.fnUntraced(function* (parent: Scope.Scope) {
  const scope = yield* Scope.make();
  const closed = yield* Deferred.make<void>();
  let closing = false;
  const close = Effect.uninterruptible(
    Effect.suspend(() => {
      if (closing) return Deferred.await(closed);
      closing = true;
      return Scope.close(scope, Exit.void).pipe(
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(closed, exit)),
        Effect.andThen(Deferred.await(closed)),
      );
    }),
  );
  yield* Scope.addFinalizer(parent, close);
  return { scope, close } satisfies CredentialAccessScope;
});
