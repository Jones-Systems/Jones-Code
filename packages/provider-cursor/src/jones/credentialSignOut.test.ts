import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { makeCursorAuth } from "../server/auth.ts";

const instanceId = ProviderInstanceId.make("cursor-sign-out");

const makeAuth = Effect.fnUntraced(function* () {
  const cleared: string[] = [];
  const auth = yield* makeCursorAuth({
    instanceId,
    displayName: "Cursor",
    enabled: true,
    store: {
      load: async () => undefined,
      save: async () => undefined,
      clear: async () => {
        cleared.push("clear");
      },
    },
    onChanged: () => Effect.void,
  });
  return { auth, cleared };
});

it.effect.each(["completes", "fails"] as const)(
  "Cursor clears its sign-in only after owned-session retirement %s",
  (outcome) =>
    Effect.gen(function* () {
      const { auth, cleared } = yield* makeAuth();
      const retiring = yield* Deferred.make<void>();
      const finishRetirement = yield* Deferred.make<void>();
      const retirementFailure = new ProviderSetupError({
        instanceId,
        operation: "stopSessions",
        detail: "Could not stop all sessions for this provider. Try again.",
      });
      const signOut = yield* auth.controller
        .logout(Effect.void, {
          awaitRetirement: Deferred.succeed(retiring, undefined).pipe(
            Effect.andThen(Deferred.await(finishRetirement)),
            Effect.andThen(outcome === "fails" ? Effect.fail(retirementFailure) : Effect.void),
          ),
          trackCleanup: () => undefined,
        })
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));

      yield* Deferred.await(retiring);
      yield* TestClock.adjust("60 seconds");
      assert.isUndefined(signOut.pollUnsafe());
      assert.deepEqual(cleared, []);

      yield* Deferred.succeed(finishRetirement, undefined);
      const exit = yield* Fiber.join(signOut);
      if (outcome === "completes") {
        assert.isTrue(Exit.isSuccess(exit) && exit.value.phase === "idle");
        assert.deepEqual(cleared, ["clear"]);
      } else {
        assert.deepEqual(exit, Exit.fail(retirementFailure));
        assert.deepEqual(cleared, []);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("Cursor sign-out stops at its deadline while retirement is still running", () =>
  Effect.gen(function* () {
    const { auth, cleared } = yield* makeAuth();
    const retiring = yield* Deferred.make<void>();
    const signOut = yield* auth.controller
      .logout(Effect.void, {
        awaitRetirement: Deferred.succeed(retiring, undefined).pipe(Effect.andThen(Effect.never)),
        trackCleanup: () => undefined,
      })
      .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));

    yield* Deferred.await(retiring);
    yield* TestClock.adjust("75 seconds");
    assert.include((yield* Fiber.join(signOut)).detail, "Sign-out timed out");
    assert.deepEqual(cleared, []);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("a failed Cursor startup's teardown failure fails its session scope's close", () =>
  Effect.gen(function* () {
    const { auth } = yield* makeAuth();
    const sessionScope = yield* Scope.make();
    const defect = new Error("Native teardown failed");
    const startup = yield* auth
      .withAccess(
        Effect.gen(function* () {
          yield* Scope.addFinalizer(yield* Scope.Scope, Effect.die(defect));
          return yield* Effect.die("native startup failed");
        }),
      )
      .pipe(Effect.provideService(Scope.Scope, sessionScope), Effect.exit);
    assert.isTrue(Exit.isFailure(startup));

    assert.deepEqual(yield* Effect.exit(Scope.close(sessionScope, Exit.void)), Exit.die(defect));
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);
