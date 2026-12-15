import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

import { makeCredentialAccessScope } from "./credentialAccessScope.ts";

it.effect("the parent close reports a child teardown failure after the child closed itself", () =>
  Effect.gen(function* () {
    const parent = yield* Scope.make();
    const defect = new Error("Native teardown failed");
    const access = yield* makeCredentialAccessScope(parent);
    yield* Scope.addFinalizer(access.scope, Effect.die(defect));

    // A failed startup closes its own child scope before the session scope closes.
    assert.deepEqual(yield* Effect.exit(access.close), Exit.die(defect));
    assert.deepEqual(yield* Effect.exit(Scope.close(parent, Exit.void)), Exit.die(defect));
    assert.deepEqual(yield* Effect.exit(access.close), Exit.die(defect));
  }),
);

it.effect("the parent close joins a child close that is still running", () =>
  Effect.gen(function* () {
    const parent = yield* Scope.make();
    const teardownStarted = yield* Deferred.make<void>();
    const finishTeardown = yield* Deferred.make<void>();
    const access = yield* makeCredentialAccessScope(parent);
    yield* Scope.addFinalizer(
      access.scope,
      Deferred.succeed(teardownStarted, undefined).pipe(
        Effect.andThen(Deferred.await(finishTeardown)),
      ),
    );

    const childClose = yield* access.close.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(teardownStarted);
    const parentClose = yield* Scope.close(parent, Exit.void).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.yieldNow;
    assert.isUndefined(parentClose.pollUnsafe());

    yield* Deferred.succeed(finishTeardown, undefined);
    yield* Fiber.join(childClose);
    yield* Fiber.join(parentClose);
  }),
);
