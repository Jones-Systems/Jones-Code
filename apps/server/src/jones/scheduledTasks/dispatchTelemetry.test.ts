import { assert, describe, it } from "@effect/vitest";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import {
  makeScheduleScanClock,
  observeScheduledDispatch,
  type DispatchReceipt,
  type ScheduleScan,
} from "./dispatchTelemetry.ts";
import { ScheduledDispatchTimeout } from "./dispatchTimeout.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const DUE = Date.parse("2026-07-01T09:00:00.000Z");

type Observed = Pick<ScheduledTask, "id" | "createdAt" | "nextRunAt" | "schedule">;
const taskOf = (schedule: ScheduledTask["schedule"]): Observed => ({
  id: "scheduled-task:telemetry" as ScheduledTask["id"],
  createdAt: "2026-06-30T09:00:00.000Z",
  nextRunAt: iso(DUE),
  schedule,
});

const scan: ScheduleScan = { scanTrigger: "periodic", pollGapMs: 5_000 };

const capture = () => {
  const entries: Array<{
    readonly level: string;
    readonly message: string;
    readonly fields: Record<string, unknown>;
  }> = [];
  return {
    entries,
    layer: Logger.layer([
      Logger.make(({ message, logLevel }) => {
        if (Array.isArray(message) && typeof message[0] === "string") {
          entries.push({
            level: logLevel,
            message: message[0],
            fields: (message[1] ?? {}) as Record<string, unknown>,
          });
        }
      }),
    ]),
    completions: () => entries.filter(({ message }) => message === "scheduled-task.dispatch"),
  };
};

const scheduleOf = {
  once: { type: "once", runAt: iso(DUE) },
  interval: { type: "interval", everyMs: 60_000 },
  fixed_time: { type: "fixed_time", timeOfDay: "09:00" },
} as const satisfies Record<string, ScheduledTask["schedule"]>;

describe("observeScheduledDispatch", () => {
  it.effect.each(["once", "interval", "fixed_time"] as const)(
    "times a %s dispatch from detection to acceptance",
    (type) => {
      const schedule = scheduleOf[type];
      const logs = capture();
      return Effect.gen(function* () {
        const task = taskOf(schedule);
        yield* TestClock.setTime(DUE + 4_000);
        const detectedAt = DUE + 4_000;
        // The dispatch waits 1s behind other work before it starts, then takes 2s to be accepted.
        yield* TestClock.adjust("1 second");
        yield* observeScheduledDispatch(scan, task, DUE, detectedAt, (receipt) =>
          Effect.sleep("2 seconds").pipe(
            Effect.andThen(receipt.accepted(task)),
            Effect.as({ dispatchFailed: false }),
          ),
        ).pipe(
          Effect.forkChild,
          Effect.flatMap((fiber) =>
            TestClock.adjust("2 seconds").pipe(Effect.andThen(Fiber.join(fiber))),
          ),
        );

        assert.deepEqual(
          logs.completions().map(({ level, fields }) => [level, fields]),
          [
            [
              "Info",
              {
                taskId: task.id,
                scheduleType: type,
                dueAt: iso(DUE),
                detectedAt: iso(detectedAt),
                dispatchStartedAt: iso(detectedAt + 1_000),
                dispatchAcceptedAt: iso(detectedAt + 3_000),
                detectionDelayMs: 4_000,
                batchWaitMs: 1_000,
                dispatchLatencyMs: 2_000,
                settledAfterMs: 2_000,
                scanTrigger: "periodic",
                pollGapMs: 5_000,
                outcome: "accepted",
                stage: null,
              },
            ],
          ],
        );
      }).pipe(Effect.provide(logs.layer));
    },
  );

  it.effect("warns when a due task waited at least five seconds for a dispatch permit", () => {
    const logs = capture();
    return Effect.gen(function* () {
      const task = taskOf({ type: "interval", everyMs: 60_000 });
      yield* TestClock.setTime(DUE);
      yield* TestClock.adjust("5 seconds");
      yield* observeScheduledDispatch(scan, task, DUE, DUE, () =>
        Effect.succeed({ dispatchFailed: false }),
      );
      const waited = logs.entries.filter(
        ({ message }) => message === "scheduled-task.dispatch-waited",
      );
      assert.deepEqual(
        waited.map(({ level, fields }) => [level, fields.batchWaitMs, fields.taskId]),
        [["Warn", 5_000, task.id]],
      );
    }).pipe(Effect.provide(logs.layer));
  });

  it.effect("does not count an acceptance for a different occurrence of the task", () => {
    const logs = capture();
    return Effect.gen(function* () {
      const task = taskOf({ type: "interval", everyMs: 60_000 });
      yield* TestClock.setTime(DUE);
      yield* observeScheduledDispatch(scan, task, DUE, DUE, (receipt: DispatchReceipt) =>
        // The row was edited since the scan: it is another occurrence now.
        receipt
          .accepted({ ...task, nextRunAt: iso(DUE + 60_000) })
          .pipe(Effect.as({ dispatchFailed: false })),
      );
      assert.equal(logs.completions()[0]?.fields.outcome, "skipped");
      assert.equal(logs.completions()[0]?.fields.dispatchAcceptedAt, null);
    }).pipe(Effect.provide(logs.layer));
  });

  it.effect("names a failed dispatch's stage and warns", () => {
    const logs = capture();
    return Effect.gen(function* () {
      const task = taskOf({ type: "once", runAt: iso(DUE) });
      yield* TestClock.setTime(DUE);
      yield* observeScheduledDispatch(scan, task, DUE, DUE, (receipt) =>
        receipt.stage.mark("thread-launch").pipe(Effect.as({ dispatchFailed: true })),
      );
      const [completion] = logs.completions();
      assert.equal(completion?.level, "Warn");
      assert.equal(completion?.fields.outcome, "failed");
      assert.equal(completion?.fields.stage, "thread-launch");
    }).pipe(Effect.provide(logs.layer));
  });

  it.effect("reports a timeout with the stage the run stopped in", () => {
    const logs = capture();
    return Effect.gen(function* () {
      const task = taskOf({ type: "fixed_time", timeOfDay: "09:00" });
      yield* TestClock.setTime(DUE);
      const exit = yield* Effect.exit(
        observeScheduledDispatch(scan, task, DUE, DUE, (receipt) =>
          receipt.stage
            .mark("dispatch")
            .pipe(
              Effect.andThen(
                Effect.fail(new ScheduledDispatchTimeout({ stage: "dispatch", timeoutMs: 90_000 })),
              ),
            ),
        ),
      );
      assert.isTrue(Exit.isFailure(exit));
      const [completion] = logs.completions();
      assert.equal(completion?.level, "Warn");
      assert.equal(completion?.fields.outcome, "timeout");
      assert.equal(completion?.fields.stage, "dispatch");
    }).pipe(Effect.provide(logs.layer));
  });

  it.effect("reports a deferred run as deferred, and an interrupted one as interrupted", () => {
    const logs = capture();
    return Effect.gen(function* () {
      const task = taskOf({ type: "interval", everyMs: 60_000 });
      yield* TestClock.setTime(DUE);
      yield* observeScheduledDispatch(scan, task, DUE, DUE, () =>
        Effect.succeed({ dispatchFailed: false, deferred: true }),
      );

      const started = yield* Deferred.make<void>();
      const fiber = yield* observeScheduledDispatch(scan, task, DUE, DUE, () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.as({ dispatchFailed: false }),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);

      assert.deepEqual(
        logs.completions().map(({ level, fields }) => [level, fields.outcome]),
        [
          ["Info", "deferred"],
          ["Info", "interrupted"],
        ],
      );
    }).pipe(Effect.provide(logs.layer));
  });

  it.effect("defects are reported as failures", () => {
    const logs = capture();
    return Effect.gen(function* () {
      const task = taskOf({ type: "interval", everyMs: 60_000 });
      yield* TestClock.setTime(DUE);
      const exit = yield* Effect.exit(
        observeScheduledDispatch(scan, task, DUE, DUE, () => Effect.die("fixture defect")),
      );
      assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause));
      assert.equal(logs.completions()[0]?.fields.outcome, "failed");
    }).pipe(Effect.provide(logs.layer));
  });
});

describe("makeScheduleScanClock", () => {
  it.effect("measures the gap between scans and labels each trigger", () =>
    Effect.gen(function* () {
      const next = makeScheduleScanClock();
      assert.deepEqual(yield* next("startup"), { scanTrigger: "startup", pollGapMs: null });
      yield* TestClock.adjust("7 seconds");
      assert.deepEqual(yield* next("periodic"), { scanTrigger: "periodic", pollGapMs: 7_000 });
      yield* TestClock.adjust("1 hour");
      assert.deepEqual(yield* next("clock-jump"), {
        scanTrigger: "clock-jump",
        pollGapMs: 3_600_000,
      });
    }),
  );
});
