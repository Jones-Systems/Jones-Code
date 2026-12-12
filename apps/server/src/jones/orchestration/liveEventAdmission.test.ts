import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import {
  makeLiveStreamBudget,
  replayAndBufferProjectedLiveEvents,
} from "../../orchestration-v2/LiveStreamBudget.ts";

const MiB = 1024 * 1024;
const large = { sequence: 2, text: "é".repeat(4_200_000) };

it.effect("delivers an indivisible event on replay and live, then advances in order", () =>
  Effect.gen(function* () {
    const pubsub = yield* PubSub.unbounded<typeof large>();
    const next = { sequence: 3, text: "next" };
    const pull = yield* Stream.toPull(
      replayAndBufferProjectedLiveEvents({
        subscribe: PubSub.subscribe(pubsub),
        afterSequence: 1,
        latestSequence: Effect.succeed(3),
        replay: () => Stream.make(large, next),
        project: (event) => event,
      }),
    );
    expect((yield* pull).map((event) => event.sequence)).toEqual([2]);
    expect(yield* pull).toEqual([next]);
    const live = { ...large, sequence: 4 };
    const reading = yield* pull.pipe(Effect.forkScoped({ startImmediately: true }));
    yield* PubSub.publish(pubsub, live);
    expect((yield* Fiber.join(reading))[0]).toBe(live);
    const tail = { sequence: 5, text: "tail" };
    const ack = yield* pull.pipe(Effect.forkScoped({ startImmediately: true }));
    yield* PubSub.publish(pubsub, tail);
    expect(yield* Fiber.join(ack)).toEqual([tail]);
  }),
);

it.effect("charges a replacement at its full size until ACK and rejects a second item", () =>
  Effect.gen(function* () {
    const budget = yield* makeLiveStreamBudget();
    const first = yield* budget.retain({ sequence: 1, text: "first" });
    const [replacement] = yield* budget.replace([first], [large]);
    const pull = yield* Stream.toPull(budget.deliver(Stream.succeed(replacement!)));
    expect((yield* pull)[0]).toBe(large);
    expect(yield* budget.usage).toEqual({
      retainedItems: 1,
      retainedSerializedBytes: Buffer.byteLength(JSON.stringify(large)),
    });
    const result = yield* budget.retain({ sequence: 3 }).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure._tag).toBe("LiveStreamBufferError");
  }),
);

it.effect("keeps explicit limits, multi-item totals and the absolute singleton ceiling hard", () =>
  Effect.gen(function* () {
    const explicit = yield* makeLiveStreamBudget({ maxSerializedBytes: 8 * MiB });
    expect((yield* explicit.retain(large).pipe(Effect.result))._tag).toBe("Failure");
    const disabled = yield* makeLiveStreamBudget({ maxItems: 0 });
    expect((yield* disabled.retain(large).pipe(Effect.result))._tag).toBe("Failure");
    const multiple = yield* makeLiveStreamBudget();
    const half = { text: "a".repeat(4 * MiB) };
    yield* multiple.retain(half);
    expect((yield* multiple.retain(half).pipe(Effect.result))._tag).toBe("Failure");
    const oversized = yield* makeLiveStreamBudget();
    const beyond = { text: "a".repeat(9 * MiB) };
    expect((yield* oversized.replace([], [beyond]).pipe(Effect.result))._tag).toBe("Failure");
  }),
);
