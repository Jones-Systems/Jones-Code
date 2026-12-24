import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { forkParked, ServerActivation } from "../../serverActivation.ts";
import { keepRunning } from "./keepRunning.ts";

describe("keepRunning", () => {
  it.effect("runs a loop again after an inherited interrupt, a failure or a plain end", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const ends = [Effect.interrupt, Effect.fail("broken"), Effect.void, Effect.never];
      let runs = 0;
      let stopped = 0;
      yield* keepRunning(
        "loop",
        Effect.suspend(() => ends[runs++]!).pipe(
          Effect.onInterrupt(() => Effect.sync(() => stopped++)),
        ),
      ).pipe(Scope.provide(scope));
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(runs, ends.length);

      const before = stopped;
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual(stopped, before + 1);
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(runs, ends.length);
    }),
  );

  it.effect("holds a parked loop until the server activates", () =>
    Effect.gen(function* () {
      const activation = yield* Deferred.make<void>();
      let runs = 0;
      yield* keepRunning(
        "parked",
        Effect.sync(() => runs++).pipe(Effect.andThen(Effect.never)),
        forkParked,
      ).pipe(Effect.provideService(ServerActivation, Deferred.await(activation)));
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(runs, 0);
      yield* Deferred.succeed(activation, undefined);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(runs, 1);
    }).pipe(Effect.scoped),
  );
});
