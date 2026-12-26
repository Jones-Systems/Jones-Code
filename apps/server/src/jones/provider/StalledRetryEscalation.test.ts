import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as StalledRetryEscalation from "./StalledRetryEscalation.ts";

const GRACE_MILLIS = Duration.toMillis(StalledRetryEscalation.STALLED_RETRY_SETTLE_GRACE);

const makeStop = (interrupt: Effect.Effect<void, string>) =>
  Effect.gen(function* () {
    const terminal = yield* Deferred.make<void>();
    const escalations: Array<StalledRetryEscalation.StalledRetryEscalationReason> = [];
    const failures: Array<Cause.Cause<string>> = [];
    const stop = yield* StalledRetryEscalation.stopStalledRetry({
      interrupt,
      terminal,
      onInterruptFailure: (cause) =>
        Effect.sync(() => {
          failures.push(cause);
        }),
      escalate: (reason) =>
        Effect.sync(() => {
          escalations.push(reason);
        }),
    }).pipe(Effect.forkChild({ startImmediately: true }));
    return { terminal, escalations, failures, stop };
  });

it.effect("does not escalate when the stop's terminal arrives within the grace", () =>
  Effect.gen(function* () {
    const { terminal, escalations, failures, stop } = yield* makeStop(Effect.void);
    yield* TestClock.adjust(Duration.millis(GRACE_MILLIS - 1));
    yield* Deferred.succeed(terminal, undefined);
    yield* Fiber.join(stop);
    yield* TestClock.adjust(Duration.millis(GRACE_MILLIS));
    assert.deepEqual(escalations, []);
    assert.lengthOf(failures, 0);
  }),
);

it.effect("does not wait when the terminal already arrived during the stop", () =>
  Effect.gen(function* () {
    const terminal = yield* Deferred.make<void>();
    const escalations: Array<StalledRetryEscalation.StalledRetryEscalationReason> = [];
    yield* StalledRetryEscalation.stopStalledRetry({
      interrupt: Deferred.succeed(terminal, undefined).pipe(Effect.asVoid),
      terminal,
      onInterruptFailure: () => Effect.void,
      escalate: (reason) =>
        Effect.sync(() => {
          escalations.push(reason);
        }),
    });
    assert.deepEqual(escalations, []);
  }),
);

it.effect("escalates a stop that was acknowledged but never ended the turn", () =>
  Effect.gen(function* () {
    const { escalations, failures, stop } = yield* makeStop(Effect.void);
    yield* TestClock.adjust(Duration.millis(GRACE_MILLIS - 1));
    assert.deepEqual(escalations, []);

    yield* TestClock.adjust("1 millis");
    yield* Fiber.join(stop);
    assert.deepEqual(escalations, ["no_terminal"]);
    assert.lengthOf(failures, 0);
  }),
);

it.effect("escalates a stop that failed when no terminal follows", () =>
  Effect.gen(function* () {
    const { escalations, failures, stop } = yield* makeStop(Effect.fail("interrupt timed out"));
    yield* TestClock.adjust(Duration.millis(GRACE_MILLIS - 1));
    assert.deepEqual(escalations, []);

    yield* TestClock.adjust("1 millis");
    yield* Fiber.join(stop);
    assert.deepEqual(escalations, ["interrupt_failed"]);
    assert.deepEqual(
      failures.map((cause) => Cause.squash(cause)),
      ["interrupt timed out"],
    );
  }),
);

it.effect("leaves a slow stop that fails but still ends the turn to settle on its own", () =>
  Effect.gen(function* () {
    const { terminal, escalations, failures, stop } = yield* makeStop(
      Effect.fail("interrupt timed out"),
    );
    yield* TestClock.adjust(Duration.millis(GRACE_MILLIS / 2));
    yield* Deferred.succeed(terminal, undefined);
    yield* Fiber.join(stop);
    assert.deepEqual(escalations, []);
    assert.lengthOf(failures, 1);
  }),
);

it.effect("escalates once, however long the stalled turn stays unsettled", () =>
  Effect.gen(function* () {
    const { escalations, stop } = yield* makeStop(Effect.void);
    yield* TestClock.adjust(Duration.millis(GRACE_MILLIS));
    yield* Fiber.join(stop);
    yield* TestClock.adjust(Duration.millis(GRACE_MILLIS * 10));
    assert.deepEqual(escalations, ["no_terminal"]);
  }),
);
