import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { failingUntilProved, lateRetirementProof } from "./lateRetirementProof.ts";

class SyntheticFailure extends Schema.TaggedError<SyntheticFailure>()("SyntheticFailure", {
  label: Schema.String,
}) {}

/** Closes one scope over these finalizers and returns the cause its closer sees. */
const closeCause = Effect.fnUntraced(function* (
  ...finalizers: ReadonlyArray<Effect.Effect<unknown>>
) {
  const scope = yield* Scope.make();
  for (const finalizer of finalizers) yield* Scope.addFinalizer(scope, finalizer);
  const exit = yield* Scope.close(scope, Exit.void).pipe(Effect.exit);
  return Exit.isFailure(exit) ? exit.cause : assert.fail("the close must keep its failure");
});

it.effect("a failed close is settled only once every failed finalizer is proved", () =>
  Effect.gen(function* () {
    const first = yield* Deferred.make<void>();
    const second = yield* Deferred.make<void>();
    const cause = yield* closeCause(
      failingUntilProved(Effect.die(new SyntheticFailure({ label: "one" })), Deferred.await(first)),
      Effect.void,
      failingUntilProved(
        Effect.die(new SyntheticFailure({ label: "two" })),
        Deferred.await(second),
      ),
    );
    const proof = lateRetirementProof(cause);
    if (proof === undefined) return assert.fail("both failures can still be proved");
    const settled = yield* proof.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(first, undefined);
    yield* Effect.yieldNow;
    assert.isUndefined(settled.pollUnsafe());
    yield* Deferred.succeed(second, undefined);
    yield* Fiber.join(settled);
  }),
);

it.effect("one failure without its own proof leaves the whole close unproved", () =>
  Effect.gen(function* () {
    const provable = failingUntilProved(
      Effect.die(new SyntheticFailure({ label: "provable" })),
      Effect.void,
    );
    const unknown = new SyntheticFailure({ label: "unknown" });
    assert.isUndefined(lateRetirementProof(yield* closeCause(provable, Effect.die(unknown))));
    assert.isUndefined(lateRetirementProof(yield* closeCause(provable, Effect.interrupt)));
    // A primitive has no identity, so equal text must never borrow another failure's proof.
    assert.isUndefined(
      lateRetirementProof(yield* closeCause(failingUntilProved(Effect.die("text"), Effect.void))),
    );
    assert.isUndefined(lateRetirementProof(Cause.empty));
  }),
);
