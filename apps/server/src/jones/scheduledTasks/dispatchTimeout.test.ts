import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import {
  SCHEDULED_DISPATCH_TIMEOUT_MS,
  ScheduledDispatchTimeout,
  isScheduledDispatchTimeout,
  makeStageTracker,
  markDispatchStage,
  withDispatchTimeout,
} from "./dispatchTimeout.ts";

describe("withDispatchTimeout", () => {
  it.effect("fails a run that outlives the bound and names the stage it stopped in", () =>
    Effect.gen(function* () {
      const tracker = makeStageTracker();
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const fiber = yield* withDispatchTimeout(
        tracker,
        tracker.mark("thread-launch").pipe(
          Effect.andThen(Deferred.succeed(started, undefined)),
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
      ).pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(started);

      yield* TestClock.adjust(SCHEDULED_DISPATCH_TIMEOUT_MS - 1);
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust(1);

      const result = yield* Fiber.join(fiber);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.isTrue(isScheduledDispatchTimeout(result.failure));
        assert.equal(
          (result.failure as ScheduledDispatchTimeout).message,
          "The scheduled run was not dispatched within 90 seconds (stopped at thread-launch).",
        );
      }
      // The stalled work is interrupted, so its own cleanup runs.
      yield* Deferred.await(interrupted);
    }),
  );

  it.effect("passes through a run that finishes in time", () =>
    Effect.gen(function* () {
      const tracker = makeStageTracker();
      const value = yield* withDispatchTimeout(
        tracker,
        Effect.sleep("30 seconds").pipe(Effect.as(7)),
      ).pipe(
        Effect.forkChild,
        Effect.flatMap((fiber) =>
          TestClock.adjust("30 seconds").pipe(Effect.andThen(Fiber.join(fiber))),
        ),
      );
      assert.equal(value, 7);
    }),
  );

  it.effect("routes stage marks from the send path to the run's tracker", () =>
    Effect.gen(function* () {
      const tracker = makeStageTracker();
      yield* withDispatchTimeout(
        tracker,
        markDispatchStage("worktree-restore").pipe(Effect.andThen(markDispatchStage("dispatch"))),
      );
      assert.equal(yield* tracker.current, "dispatch");
      // Outside a scheduled run the hook does nothing and does not fail.
      yield* markDispatchStage("worktree-restore");
      assert.equal(yield* tracker.current, "dispatch");
    }),
  );

  it.effect("starts at the queue check and records the latest stage", () =>
    Effect.gen(function* () {
      const tracker = makeStageTracker();
      assert.equal(yield* tracker.current, "queued-wake");
      yield* tracker.mark("record");
      assert.equal(yield* tracker.current, "record");
    }),
  );
});
