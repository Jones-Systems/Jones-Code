import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { makePromptDeliveryEvidence, retireInactiveRuntime } from "./inactivityRetirement.ts";

it.effect("requires the captured scope and positive process exit, in order", () =>
  Effect.gen(function* () {
    let closed = false;
    const scope = yield* Scope.make();
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        closed = true;
      }),
    );
    assert.isTrue(
      yield* retireInactiveRuntime(
        scope,
        Effect.sync(() => closed),
      ),
    );
    assert.isFalse(yield* retireInactiveRuntime(yield* Scope.make(), undefined));
    assert.isFalse(yield* retireInactiveRuntime(yield* Scope.make(), Effect.succeed(false)));
    assert.isFalse(yield* retireInactiveRuntime(undefined, Effect.succeed(true)));
  }),
);

it.effect.each(["exit", "scope"])(
  "fails closed on an unconfirmed %s and lets late cleanup finish",
  (stage) =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      const scope = yield* Scope.make();
      if (stage === "scope") yield* Scope.addFinalizer(scope, Deferred.await(done));
      const retirement = yield* retireInactiveRuntime(
        scope,
        Deferred.await(done).pipe(Effect.as(true)),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("10 seconds");
      assert.isFalse(yield* Fiber.join(retirement));
      yield* Deferred.succeed(done, undefined);
    }),
);

it.effect("requires live root output after the exact prompt was dispatched", () =>
  Effect.gen(function* () {
    const evidence = makePromptDeliveryEvidence();
    const sent = yield* Deferred.make<void>();
    evidence.observeRootOutput(sent, "agent_message");
    yield* Deferred.succeed(sent, undefined);
    for (const kind of ["user_message", "usage_update", "tool_call_update", "state_update"]) {
      evidence.observeRootOutput(sent, kind);
    }
    assert.isFalse(evidence.confirmed(sent));
    evidence.observeRootOutput(sent, "agent_thought_chunk");
    assert.isTrue(evidence.confirmed(sent));
    assert.isFalse(evidence.confirmed(yield* Deferred.make<void>()));
  }),
);
