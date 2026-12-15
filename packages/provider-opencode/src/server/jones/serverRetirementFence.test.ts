import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { expect } from "vite-plus/test";

import * as RetirementFence from "./serverRetirementFence.ts";

// A scope whose cleanup fails, as a kill that could not signal its process would.
const failingScope = Effect.gen(function* () {
  const scope = yield* Scope.make();
  yield* Scope.addFinalizer(scope, Effect.die(new Error("kill failed")));
  return scope;
});

it.effect("keeps fencing after a failed termination until the process exits", () =>
  Effect.gen(function* () {
    const keys = ["fence-failed-termination"];
    const awaitingExit = yield* Deferred.make<void>();
    const exited = yield* Deferred.make<number>();
    const retirement = yield* RetirementFence.retire({
      keys,
      scope: yield* failingScope,
      server: "first",
      exit: Deferred.succeed(awaitingExit, undefined).pipe(Effect.andThen(Deferred.await(exited))),
    });

    // The cleanup has failed and the fence is waiting on the exit signal alone.
    yield* Deferred.await(awaitingExit);
    expect(yield* Deferred.isDone(retirement.settled)).toBe(false);
    expect(RetirementFence.pendingRetirement(keys)).toBe(retirement);

    yield* Deferred.succeed(exited, 0);
    yield* Deferred.await(retirement.settled);
    expect(RetirementFence.pendingRetirement(keys)).toBeUndefined();
    expect(RetirementFence.isFencing(retirement)).toBe(false);
  }),
);

it.effect("never lifts a fence whose cleanup failed without an exit to confirm it", () =>
  Effect.gen(function* () {
    const keys = ["fence-unconfirmed-cleanup"];
    const retirement = yield* RetirementFence.retire({
      keys,
      scope: yield* failingScope,
      server: undefined,
      exit: undefined,
    });

    const failure = yield* Deferred.await(retirement.settled).pipe(Effect.flip);
    expect(failure._tag).toBe("UnconfirmedRetirement");
    expect(RetirementFence.pendingRetirement(keys)).toBe(retirement);
    expect(RetirementFence.isFencing(retirement)).toBe(true);
  }),
);

it.effect("waits for both the cleanup and the exit before lifting", () =>
  Effect.gen(function* () {
    const keys = ["fence-cleanup-and-exit"];
    const releaseCleanup = yield* Deferred.make<void>();
    const scope = yield* Scope.make();
    yield* Scope.addFinalizer(scope, Deferred.await(releaseCleanup));
    const retirement = yield* RetirementFence.retire({
      keys,
      scope,
      server: "first",
      // The process is already gone; its cleanup is not done yet.
      exit: Effect.succeed(0),
    });

    yield* Effect.yieldNow;
    expect(RetirementFence.pendingRetirement(keys)).toBe(retirement);
    yield* Deferred.succeed(releaseCleanup, undefined);
    yield* Deferred.await(retirement.settled);
    expect(RetirementFence.pendingRetirement(keys)).toBeUndefined();
  }),
);

it.effect("fences every owner that shares any of the retirement's keys", () =>
  Effect.gen(function* () {
    const exited = yield* Deferred.make<number>();
    const scope = yield* Scope.make();
    const retirement = yield* RetirementFence.retire({
      keys: ["fence-instance-a", "fence-shared-directory"],
      scope,
      server: "first",
      exit: Deferred.await(exited),
    });

    expect(RetirementFence.pendingRetirement(["fence-instance-a"])).toBe(retirement);
    expect(RetirementFence.pendingRetirement(["fence-instance-b", "fence-shared-directory"])).toBe(
      retirement,
    );
    expect(RetirementFence.retirementOf(["fence-shared-directory"], "first")).toBe(retirement);
    expect(
      RetirementFence.pendingRetirement(["fence-instance-b", "fence-other-directory"]),
    ).toBeUndefined();

    yield* Deferred.succeed(exited, 0);
    yield* Deferred.await(retirement.settled);
    expect(RetirementFence.pendingRetirement(["fence-shared-directory"])).toBeUndefined();
    expect(RetirementFence.pendingRetirement(["fence-instance-a"])).toBeUndefined();
    yield* Scope.close(scope, Exit.void);
  }),
);
