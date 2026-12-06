import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ServerActivation from "../serverActivation.ts";
import { CurrentScheduleScan } from "../jones/scheduledTasks/dispatchTelemetry.ts";
import * as Scheduler from "./Scheduler.ts";

it.effect("labels startup and measures the gap between admitted scans", () =>
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const scans = yield* Queue.unbounded<unknown>();
    const release = yield* Deferred.make<void>();
    yield* scheduler.register(
      "measured",
      CurrentScheduleScan.pipe(
        Effect.flatMap((scan) => Queue.offer(scans, scan)),
        Effect.andThen(Deferred.await(release)),
      ),
    );
    assert.deepEqual(yield* Queue.take(scans), { scanTrigger: "startup", pollGapMs: null });
    yield* TestClock.adjust("10 seconds");
    assert.equal(yield* Queue.size(scans), 0);
    yield* Deferred.succeed(release, undefined);
    yield* TestClock.adjust("5 seconds");
    assert.deepEqual(yield* Queue.take(scans), { scanTrigger: "periodic", pollGapMs: 15_000 });
    yield* TestClock.adjust("5 seconds");
    assert.deepEqual(yield* Queue.take(scans), { scanTrigger: "periodic", pollGapMs: 5_000 });
  }).pipe(Effect.provide(Scheduler.layer)),
);

it.effect("keeps other sources running after a source defects", () =>
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const receipts = yield* Queue.unbounded<string>();
    yield* scheduler.register(
      "broken",
      Queue.offer(receipts, "broken").pipe(Effect.andThen(Effect.die("fixture failure"))),
    );
    yield* scheduler.register("healthy", Queue.offer(receipts, "healthy").pipe(Effect.asVoid));
    for (let tick = 0; tick < 3; tick += 1) {
      if (tick > 0) yield* TestClock.adjust("5 seconds");
      assert.deepEqual([yield* Queue.take(receipts), yield* Queue.take(receipts)].sort(), [
        "broken",
        "healthy",
      ]);
    }
  }).pipe(Effect.provide(Scheduler.layer)),
);

it.effect("does not overlap slow work or hold up another source", () =>
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const runs = yield* Ref.make(0);
    const receipts = yield* Queue.unbounded<void>();
    yield* scheduler.register(
      "slow",
      Ref.update(runs, (n) => n + 1).pipe(
        Effect.andThen(Deferred.succeed(started, undefined)),
        Effect.andThen(Deferred.await(release)),
      ),
    );
    yield* scheduler.register("healthy", Queue.offer(receipts, undefined).pipe(Effect.asVoid));
    yield* Deferred.await(started);
    yield* Queue.take(receipts);
    yield* TestClock.adjust("10 seconds");
    yield* Queue.take(receipts);
    yield* Queue.take(receipts);
    assert.equal(yield* Ref.get(runs), 1);
    yield* Deferred.succeed(release, undefined);
    yield* TestClock.adjust("5 seconds");
    yield* Queue.take(receipts);
    assert.equal(yield* Ref.get(runs), 2);
  }).pipe(Effect.provide(Scheduler.layer)),
);

it.effect("unregisters closed sources and interrupts their in-flight work", () =>
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const started = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const runs = yield* Ref.make(0);
    const registration = yield* Effect.scoped(
      scheduler
        .register(
          "scoped",
          Ref.update(runs, (n) => n + 1).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(stopped, undefined)),
          ),
        )
        .pipe(Effect.andThen(Effect.never)),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(registration);
    yield* Deferred.await(stopped);
    const receipts = yield* Queue.unbounded<void>();
    yield* scheduler.register("remaining", Queue.offer(receipts, undefined).pipe(Effect.asVoid));
    yield* Queue.take(receipts);
    yield* TestClock.adjust("5 seconds");
    yield* Queue.take(receipts);
    assert.equal(yield* Ref.get(runs), 1);
  }).pipe(Effect.provide(Scheduler.layer)),
);

it.effect("holds due work and the clock until startup recovery activates the server", () =>
  Effect.gen(function* () {
    const activation = yield* Deferred.make<void>();
    const runs = yield* Ref.make(0);
    const ran = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      yield* scheduler.register(
        "due",
        Ref.update(runs, (n) => n + 1).pipe(Effect.andThen(Deferred.succeed(ran, undefined))),
      );
      yield* TestClock.adjust("10 seconds");
      assert.equal(yield* Ref.get(runs), 0);
      yield* Deferred.succeed(activation, undefined);
      yield* Deferred.await(ran);
    }).pipe(
      Effect.provide(Scheduler.layer),
      Effect.provideService(ServerActivation.ServerActivation, Deferred.await(activation)),
    );
    assert.isAtLeast(yield* Ref.get(runs), 1);
  }),
);

it.effect("starts each tick's work in its own trace, not the registering span's", () =>
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const traceIds = yield* Queue.unbounded<string>();
    const serverSpan = yield* Effect.makeSpan("server.runServerCommand");
    yield* scheduler
      .register(
        "traced",
        Effect.currentSpan.pipe(
          Effect.flatMap((span) => Queue.offer(traceIds, span.traceId)),
          Effect.withSpan("tick"),
          Effect.orDie,
        ),
      )
      .pipe(Effect.withParentSpan(serverSpan));
    const first = yield* Queue.take(traceIds);
    yield* TestClock.adjust("5 seconds");
    const second = yield* Queue.take(traceIds);
    assert.notEqual(first, serverSpan.traceId);
    assert.notEqual(second, serverSpan.traceId);
    assert.notEqual(first, second);
  }).pipe(Effect.provide(Scheduler.layer)),
);

const captureLogs = () => {
  const entries: Array<{ readonly message: string; readonly fields: Record<string, unknown> }> = [];
  return {
    entries,
    layer: Logger.layer([
      Logger.make(({ message }) => {
        if (Array.isArray(message) && typeof message[0] === "string") {
          entries.push({
            message: message[0],
            fields: (message[1] ?? {}) as Record<string, unknown>,
          });
        }
      }),
    ]),
  };
};

it.effect(
  "warns when a source keeps its permit while ticks are dropped, then reports recovery",
  () => {
    const logs = captureLogs();
    return Effect.gen(function* () {
      const scheduler = yield* Scheduler.Scheduler;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* scheduler.register(
        "stuck",
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      yield* Deferred.await(started);

      yield* TestClock.adjust("10 seconds");
      assert.deepEqual(
        logs.entries.filter(({ message }) => message.startsWith("scheduler.")),
        [],
      );
      // The third dropped tick finds the source busy for 15 seconds.
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(
        logs.entries.filter(({ message }) => message.startsWith("scheduler.")),
        [
          {
            message: "scheduler.source-busy",
            fields: { source: "stuck", busyMs: 15_000, droppedTicks: 3 },
          },
        ],
      );

      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(
        logs.entries.filter(({ message }) => message === "scheduler.source-recovered"),
        [
          {
            message: "scheduler.source-recovered",
            fields: { source: "stuck", busyMs: 15_000, droppedTicks: 3 },
          },
        ],
      );
    }).pipe(Effect.provide(Scheduler.layer.pipe(Layer.provideMerge(logs.layer))));
  },
);

it.effect("scans at once after the wall clock jumps, as after a system suspend", () => {
  const logs = captureLogs();
  // The wall clock can leap while the sleep timer keeps its own time, as it does across a suspend.
  let leapMs = 0;
  const wallClock = Layer.effect(
    Clock.Clock,
    Effect.map(Clock.Clock, (timer): Clock.Clock => ({
      currentTimeMillisUnsafe: () => timer.currentTimeMillisUnsafe() + leapMs,
      currentTimeMillis: Effect.sync(() => timer.currentTimeMillisUnsafe() + leapMs),
      currentTimeNanosUnsafe: () => timer.currentTimeNanosUnsafe(),
      currentTimeNanos: timer.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => timer.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: timer.monotonicTimeNanos,
      sleep: timer.sleep,
    })),
  );
  return Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const scans = yield* Queue.unbounded<unknown>();
    yield* scheduler.register(
      "woken",
      CurrentScheduleScan.pipe(Effect.flatMap((scan) => Queue.offer(scans, scan))),
    );
    assert.deepEqual(yield* Queue.take(scans), { scanTrigger: "startup", pollGapMs: null });

    // The machine slept for an hour: the 5 second sleep ends with the wall clock an hour ahead.
    leapMs = 60 * 60 * 1_000;
    yield* TestClock.adjust("5 seconds");
    assert.equal(((yield* Queue.take(scans)) as { scanTrigger: string }).scanTrigger, "clock-jump");
    assert.deepEqual(
      logs.entries.filter(({ message }) => message === "scheduler.clock-jump"),
      [
        {
          message: "scheduler.clock-jump",
          fields: { elapsedMs: 3_605_000, expectedMs: 5_000, driftMs: 3_600_000 },
        },
      ],
    );

    // Ordinary ticks afterwards are periodic again.
    yield* TestClock.adjust("5 seconds");
    assert.equal(((yield* Queue.take(scans)) as { scanTrigger: string }).scanTrigger, "periodic");
    assert.equal(
      logs.entries.filter(({ message }) => message === "scheduler.clock-jump").length,
      1,
    );
  }).pipe(
    Effect.provide(Scheduler.layer.pipe(Layer.provide(wallClock), Layer.provideMerge(logs.layer))),
  );
});
