import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

import { makeProviderSessionClosures } from "./providerSessionClosures.ts";

const providerA = ProviderInstanceId.make("provider-a");

it.effect("a second close of a registered scope joins the finalizers already running", () =>
  Effect.gen(function* () {
    const finishTeardown = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const closures = yield* makeProviderSessionClosures(Effect.void);
      const parent = yield* Scope.make();
      const sessionScope = yield* Scope.make();
      const teardownStarted = yield* Deferred.make<void>();
      yield* closures.register(sessionScope, { instanceId: providerA });
      yield* Scope.addFinalizer(
        parent,
        closures.closeAll((scope) => Scope.close(scope, Exit.void)),
      );
      yield* Scope.addFinalizer(
        sessionScope,
        Deferred.succeed(teardownStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishTeardown)),
        ),
      );

      // The parent's close is the first closer, as at server shutdown.
      const parentClose = yield* Scope.close(parent, Exit.void).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(teardownStarted);
      const completion = yield* closures.start(sessionScope, Scope.close(sessionScope, Exit.void));
      yield* Effect.yieldNow;
      assert.isFalse(yield* Deferred.isDone(completion));

      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(parentClose);
      yield* Deferred.await(completion);
    }).pipe(Effect.ensuring(Deferred.succeed(finishTeardown, undefined)));
  }),
);

it.effect("a parent close settles a registered startup that sign-out is waiting on", () =>
  Effect.gen(function* () {
    const finishTeardown = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const closures = yield* makeProviderSessionClosures(Effect.void);
      const parent = yield* Scope.make();
      const sessionScope = yield* Scope.make();
      let nativeClosed = false;
      yield* closures.register(sessionScope, { instanceId: providerA });
      yield* Scope.addFinalizer(
        parent,
        closures.closeAll((scope) => Scope.close(scope, Exit.void)),
      );
      yield* closures.beginStartup(sessionScope);
      yield* Scope.addFinalizer(
        sessionScope,
        Deferred.await(finishTeardown).pipe(
          Effect.andThen(
            Effect.sync(() => {
              nativeClosed = true;
            }),
          ),
        ),
      );

      const retired = yield* closures
        .retire({ instanceId: providerA }, Effect.void, () => Effect.succeed(false))
        .pipe(Effect.forkChild({ startImmediately: true }));
      const parentClose = yield* Scope.close(parent, Exit.void).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.yieldNow;
      assert.isUndefined(retired.pollUnsafe());

      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(parentClose);
      yield* Fiber.join(retired);
      assert.isTrue(nativeClosed);
      // A finished closure leaves nothing for a later sign-out to wait on.
      yield* closures.retire({ instanceId: providerA }, Effect.void, () => Effect.succeed(false));
    }).pipe(Effect.ensuring(Deferred.succeed(finishTeardown, undefined)));
  }),
);
