import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import {
  CLOCK_JUMP_ELAPSED_MS,
  SOURCE_BUSY_WARNING_MS,
  detectClockJump,
  makeSourceHealth,
} from "./schedulerHealth.ts";

describe("detectClockJump", () => {
  it("accepts a sleep that took about as long as it should", () => {
    assert.isUndefined(detectClockJump(1_000, 6_000, 5_000));
    assert.isUndefined(detectClockJump(1_000, 1_000 + CLOCK_JUMP_ELAPSED_MS, 5_000));
  });

  it("reports a sleep the wall clock saw as much longer, such as a system suspend", () => {
    assert.deepEqual(detectClockJump(0, 3_600_000, 5_000), {
      elapsedMs: 3_600_000,
      expectedMs: 5_000,
      driftMs: 3_595_000,
    });
    assert.isDefined(detectClockJump(0, CLOCK_JUMP_ELAPSED_MS + 1, 5_000));
  });

  it("reports a wall clock that moved backwards", () => {
    assert.deepEqual(detectClockJump(10_000, 4_000, 5_000), {
      elapsedMs: -6_000,
      expectedMs: 5_000,
      driftMs: -11_000,
    });
  });
});

const captured = () => {
  const entries: Array<{ message: string; fields: Record<string, unknown> }> = [];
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

describe("makeSourceHealth", () => {
  it.effect("stays quiet until the source has held its permit past the warning age", () => {
    const logs = captured();
    return Effect.gen(function* () {
      const health = makeSourceHealth("scheduled-tasks");
      yield* health.holding(
        Effect.gen(function* () {
          yield* health.dropped;
          yield* TestClock.adjust(SOURCE_BUSY_WARNING_MS - 1);
          yield* health.dropped;
        }),
      );
      assert.deepEqual(logs.entries, []);
    }).pipe(Effect.provide(logs.layer));
  });

  it.effect(
    "warns with the busy time and dropped ticks, repeating no faster than every minute",
    () => {
      const logs = captured();
      return Effect.gen(function* () {
        const health = makeSourceHealth("scheduled-tasks");
        yield* health.holding(
          Effect.gen(function* () {
            for (let tick = 0; tick < 3; tick++) {
              yield* TestClock.adjust(5_000);
              yield* health.dropped;
            }
            // Busy for 15s with three ticks dropped: warns once.
            yield* TestClock.adjust(5_000);
            yield* health.dropped;
            yield* TestClock.adjust(5_000);
            yield* health.dropped;
            yield* TestClock.adjust(60_000);
            yield* health.dropped;
          }),
        );
        assert.deepEqual(
          logs.entries.map(({ message, fields }) => [message, fields]),
          [
            [
              "scheduler.source-busy",
              { source: "scheduled-tasks", busyMs: 15_000, droppedTicks: 3 },
            ],
            [
              "scheduler.source-busy",
              { source: "scheduled-tasks", busyMs: 85_000, droppedTicks: 6 },
            ],
            [
              "scheduler.source-recovered",
              { source: "scheduled-tasks", busyMs: 85_000, droppedTicks: 6 },
            ],
          ],
        );
      }).pipe(Effect.provide(logs.layer));
    },
  );

  it.effect("does not report recovery for a source that never warned, and resets per scan", () => {
    const logs = captured();
    return Effect.gen(function* () {
      const health = makeSourceHealth("scheduled-tasks");
      yield* health.holding(health.dropped);
      yield* TestClock.adjust(30_000);
      yield* health.holding(health.dropped);
      assert.deepEqual(logs.entries, []);
    }).pipe(Effect.provide(logs.layer));
  });
});
