import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { sleepSilenceTick } from "./silenceSleepGuard.ts";
import { nextClaudeSilenceDeadline, waitForClaudeSilence } from "./claudeSilenceWatch.ts";

it.effect("ten minutes on TestClock produces twenty ordinary ticks", () =>
  Effect.gen(function* () {
    const budget = { used: false };
    const ticks = yield* Effect.forEach(Array.from({ length: 20 }), () =>
      sleepSilenceTick(600_000, budget),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("10 minutes");
    assert.deepEqual(yield* Fiber.join(ticks), Array(20).fill(false));
  }),
);

it.effect.each(["monotonic", "wall"] as const)(
  "grants one wake reset for a %s discontinuity",
  (mode) =>
    Effect.gen(function* () {
      const base = yield* Clock.Clock;
      let offset = 0;
      const clock: Clock.Clock = {
        ...base,
        currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + offset,
        monotonicTimeNanosUnsafe: () =>
          base.monotonicTimeNanosUnsafe() +
          (mode === "monotonic" ? BigInt(offset) * 1_000_000n : 0n),
        sleep: (duration) => base.sleep(duration),
      };
      const budget = { used: false };
      const tick = sleepSilenceTick(60_000, budget, (ms) =>
        Effect.sleep(ms).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              offset += 3_600_000;
            }),
          ),
        ),
      ).pipe(Effect.provideService(Clock.Clock, clock));
      const result = yield* Effect.all([tick, tick], { concurrency: 1 }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(yield* Fiber.join(result), [true, false]);
    }),
);

it.effect("moves a near-expired Claude phase across wake and retains the bounded ceiling", () =>
  Effect.gen(function* () {
    const wake = { used: false };
    const start = yield* Clock.currentTimeMillis;
    let phase = start - 1_799_000;
    const deadline = nextClaudeSilenceDeadline({ nowMs: start, phaseStartedAtMs: phase });
    let first = true;
    const task = yield* waitForClaudeSilence(
      deadline,
      wake,
      (shifted) => {
        phase = shifted;
      },
      (ms) => {
        const delay = first ? 3_600_000 : ms;
        first = false;
        return Effect.sleep(delay);
      },
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust(3_600_000);
    assert.isTrue(wake.used);
    assert.equal(
      nextClaudeSilenceDeadline({ nowMs: yield* Clock.currentTimeMillis, phaseStartedAtMs: phase })
        .delayMs,
      30_000,
    );
    yield* TestClock.adjust(29_999);
    assert.isUndefined(task.pollUnsafe());
    yield* TestClock.adjust(1);
    yield* Fiber.join(task);
  }),
);

it.effect("a backward wall clock step cannot extend a Claude silence deadline", () =>
  Effect.gen(function* () {
    const base = yield* Clock.Clock;
    let offset = 0;
    const wall = () => base.currentTimeMillisUnsafe() + offset;
    const clock: Clock.Clock = {
      ...base,
      currentTimeMillisUnsafe: wall,
      currentTimeMillis: Effect.sync(wall),
      monotonicTimeNanos: base.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
      sleep: (duration) => base.sleep(duration),
    };
    const task = yield* waitForClaudeSilence(
      nextClaudeSilenceDeadline({ nowMs: 0, phaseStartedAtMs: undefined }),
      { used: false },
      () => assert.fail("clock correction is not a wake"),
    ).pipe(Effect.provideService(Clock.Clock, clock), Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    offset -= 3_600_000;
    yield* TestClock.adjust("9 minutes");
    assert.isDefined(task.pollUnsafe());
    assert.isFalse(yield* Fiber.join(task));
  }),
);

it.effect("reports the ceiling that actually expires after a wake", () =>
  Effect.gen(function* () {
    const deadline = nextClaudeSilenceDeadline({ nowMs: 0, phaseStartedAtMs: -1_200_000 });
    assert.isFalse(deadline.ceilingBound);
    let ticks = 0;
    const task = yield* waitForClaudeSilence(
      deadline,
      { used: false },
      () => {},
      (ms) => Effect.sleep(++ticks === 2 ? 3_600_000 : ms),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust(4_200_000);
    assert.isTrue(yield* Fiber.join(task));
  }),
);
