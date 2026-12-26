import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  CODEX_TURN_SILENCE_BUDGET_MS,
  codexTurnSilenceMessage,
  makeCodexTurnSilenceGuard,
} from "./CodexTurnSilence.ts";

const BUDGET = CODEX_TURN_SILENCE_BUDGET_MS;
const GENERATION = "generation-1";
const THREAD = "thread-1";

const frame = (method: string, params: Record<string, unknown> = { threadId: THREAD }) => ({
  method,
  params,
});
const itemFrame = (method: "item/started" | "item/completed", id: string, type: string) =>
  frame(method, { threadId: THREAD, turnId: "turn-1", item: { id, type } });

/** Starts a watch on the guard and records each time it fails the turn. */
const startWatch = Effect.fnUntraced(function* (
  options: { readonly suppressed?: () => boolean; readonly current?: () => boolean } = {},
) {
  const guard = yield* makeCodexTurnSilenceGuard();
  const fired: Array<number> = [];
  const watcher = yield* guard
    .watch({
      runtimeGeneration: GENERATION,
      nativeThreadId: THREAD,
      nativeTurnId: "turn-1",
      isCurrent: Effect.sync(() => options.current?.() ?? true),
      isSuppressed: Effect.sync(() => options.suppressed?.() ?? false),
      onSilent: (silentMs) =>
        Effect.sync(() => {
          fired.push(silentMs);
        }),
    })
    .pipe(Effect.forkScoped({ startImmediately: true }));
  const observe = (value: unknown, generation = GENERATION) =>
    guard.observeFrame(generation, value);
  return { guard, fired, watcher, observe };
});

describe("CodexTurnSilence", () => {
  it.effect("grants a full grace window on wake only once without progress", () =>
    Effect.gen(function* () {
      const base = yield* Clock.Clock;
      let jump = 0;
      const { fired, watcher } = yield* startWatch().pipe(
        Effect.provideService(Clock.Clock, {
          ...base,
          currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + jump,
          monotonicTimeNanosUnsafe: () =>
            base.monotonicTimeNanosUnsafe() + BigInt(jump) * 1_000_000n,
          sleep: (duration) => base.sleep(duration),
        }),
      );
      yield* TestClock.adjust(BUDGET - 1);
      jump += 3_600_000;
      yield* TestClock.adjust(BUDGET);
      assert.deepEqual(fired, []);
      jump += 3_600_000;
      yield* TestClock.adjust(1);
      yield* Fiber.join(watcher);
      assert.deepEqual(fired, [BUDGET + 3_600_000]);
    }),
  );

  it.effect.each(["turn-1", "other"] as const)(
    "renews wake grace only for same-turn output (%s)",
    (turnId) =>
      Effect.gen(function* () {
        const base = yield* Clock.Clock;
        let jump = 0;
        const { fired, observe } = yield* startWatch().pipe(
          Effect.provideService(Clock.Clock, {
            ...base,
            currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + jump,
            monotonicTimeNanosUnsafe: () =>
              base.monotonicTimeNanosUnsafe() + BigInt(jump) * 1_000_000n,
            sleep: (duration) => base.sleep(duration),
          }),
        );
        yield* TestClock.adjust(BUDGET - 1);
        jump += 3_600_000;
        yield* TestClock.adjust(1);
        observe(frame("item/agentMessage/delta", { threadId: THREAD, turnId, delta: "answer" }));
        observe(frame("thread/status/changed"));
        yield* TestClock.adjust(BUDGET - 1);
        jump += 3_600_000;
        yield* TestClock.adjust(1);
        assert.deepEqual(fired, turnId === "turn-1" ? [] : [BUDGET + 3_600_000]);
        yield* TestClock.adjust(BUDGET);
        assert.lengthOf(fired, 1);
      }).pipe(Effect.scoped),
  );

  it.effect("fails a turn that sends nothing for the whole budget, once", () =>
    Effect.gen(function* () {
      const { fired, watcher } = yield* startWatch();

      yield* TestClock.adjust(BUDGET - 1);
      assert.deepEqual(fired, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(fired, [BUDGET]);

      // The watch ends with the failure, so a long wait afterwards cannot fail the turn again.
      yield* Fiber.await(watcher);
      yield* TestClock.adjust(BUDGET * 3);
      assert.lengthOf(fired, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("restarts the budget whenever the turn's thread sends a frame", () =>
    Effect.gen(function* () {
      const { fired, observe } = yield* startWatch();

      yield* TestClock.adjust(BUDGET - 1);
      observe(frame("item/agentMessage/delta"));
      yield* TestClock.adjust(BUDGET - 1);
      assert.deepEqual(fired, [], "the delta restarted the budget");
      observe(frame("error", { threadId: THREAD, turnId: "turn-1", willRetry: true }));
      yield* TestClock.adjust(BUDGET - 1);
      assert.deepEqual(fired, [], "a retry notice is activity too");
      yield* TestClock.adjust(1);
      assert.deepEqual(fired, [BUDGET]);
    }).pipe(Effect.scoped),
  );

  it.effect("counts a frame this build cannot decode as activity", () =>
    Effect.gen(function* () {
      const { fired, observe } = yield* startWatch();

      yield* TestClock.adjust(BUDGET - 1);
      // A reshaped delta and a method from a newer Codex never reach a typed handler.
      observe(frame("item/agentMessage/delta", { threadId: THREAD, turnId: 7, delta: { new: 1 } }));
      yield* TestClock.adjust(BUDGET - 1);
      observe(frame("item/futureStream/delta"));
      yield* TestClock.adjust(BUDGET - 1);
      assert.deepEqual(fired, []);
    }).pipe(Effect.scoped),
  );

  it.effect("ignores replies, other threads, other generations and unaddressed frames", () =>
    Effect.gen(function* () {
      const { fired, observe } = yield* startWatch();

      yield* TestClock.adjust(BUDGET - 1);
      observe(frame("thread/status/changed"));
      observe(frame("thread/tokenUsage/updated"));
      observe({ id: 3, result: { thread: { id: THREAD } } });
      observe(frame("item/agentMessage/delta", { threadId: "thread-2" }));
      observe(frame("item/agentMessage/delta"), "generation-2");
      observe(frame("account/rateLimits/updated", { rateLimits: {} }));
      observe("not a frame");
      observe(null);
      yield* TestClock.adjust(1);
      assert.deepEqual(fired, [BUDGET]);
    }).pipe(Effect.scoped),
  );

  it.effect("holds the budget while a command runs and restarts it when the command ends", () =>
    Effect.gen(function* () {
      const { fired, observe } = yield* startWatch();

      observe(itemFrame("item/started", "cmd-1", "commandExecution"));
      yield* TestClock.adjust(BUDGET * 3);
      assert.deepEqual(fired, [], "a long silent command is not a silent turn");

      observe(itemFrame("item/completed", "cmd-1", "commandExecution"));
      yield* TestClock.adjust(BUDGET - 1);
      assert.deepEqual(fired, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(fired, [BUDGET]);
    }).pipe(Effect.scoped),
  );

  it.effect("holds for every tool item and for item types it does not know", () =>
    Effect.gen(function* () {
      const { fired, observe } = yield* startWatch();

      for (const [index, type] of [
        "mcpToolCall",
        "dynamicToolCall",
        "collabAgentToolCall",
        "webSearch",
        "contextCompaction",
        "sleep",
        "futureCodexItem",
      ].entries())
        observe(itemFrame("item/started", `item-${index}`, type));
      yield* TestClock.adjust(BUDGET * 2);
      assert.deepEqual(fired, []);
    }).pipe(Effect.scoped),
  );

  it.effect("does not hold for items the model streams", () =>
    Effect.gen(function* () {
      const { fired, observe } = yield* startWatch();

      observe(itemFrame("item/started", "msg-1", "agentMessage"));
      observe(itemFrame("item/started", "reason-1", "reasoning"));
      yield* TestClock.adjust(BUDGET);
      assert.deepEqual(fired, [BUDGET], "a stalled model stream is a silent turn");
    }).pipe(Effect.scoped),
  );

  it.effect("forgets work left open by an earlier turn on the thread", () =>
    Effect.gen(function* () {
      const { fired, observe } = yield* startWatch();

      observe(itemFrame("item/started", "cmd-1", "commandExecution"));
      observe(frame("turn/completed", { threadId: THREAD, turn: { id: "turn-1" } }));
      yield* TestClock.adjust(BUDGET);
      assert.deepEqual(fired, [BUDGET]);
    }).pipe(Effect.scoped),
  );

  it.effect("holds while a request waits for an answer and restarts the budget after it", () =>
    Effect.gen(function* () {
      const { guard, fired } = yield* startWatch();
      const answer = yield* Deferred.make<string>();
      const handled = yield* guard
        .holdWhileHandling(GENERATION, { threadId: THREAD }, Deferred.await(answer))
        .pipe(Effect.forkScoped({ startImmediately: true }));

      yield* TestClock.adjust(BUDGET * 3);
      assert.deepEqual(fired, [], "waiting for the user is not silence");

      yield* Deferred.succeed(answer, "accept");
      assert.equal(yield* Fiber.join(handled), "accept");
      yield* TestClock.adjust(BUDGET - 1);
      assert.deepEqual(fired, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(fired, [BUDGET]);
    }).pipe(Effect.scoped),
  );

  it.effect("lets go of a request that Codex resolves by interrupting its handler", () =>
    Effect.gen(function* () {
      const { guard, fired } = yield* startWatch();
      const handled = yield* guard
        .holdWhileHandling(GENERATION, { threadId: THREAD }, Effect.never)
        .pipe(Effect.forkScoped({ startImmediately: true }));

      yield* TestClock.adjust(BUDGET * 2);
      yield* Fiber.interrupt(handled);
      yield* TestClock.adjust(BUDGET);
      assert.deepEqual(fired, [BUDGET]);
    }).pipe(Effect.scoped),
  );

  it.effect("holds every thread of the generation for a request that names none", () =>
    Effect.gen(function* () {
      const { guard, fired } = yield* startWatch();
      const answer = yield* Deferred.make<void>();
      yield* guard
        .holdWhileHandling(GENERATION, {}, Deferred.await(answer))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      // A legacy approval names its conversation, which is the native thread.
      yield* guard
        .holdWhileHandling("generation-2", { conversationId: THREAD }, Effect.never)
        .pipe(Effect.forkScoped({ startImmediately: true }));

      yield* TestClock.adjust(BUDGET * 2);
      assert.deepEqual(fired, []);
      yield* Deferred.succeed(answer, undefined);
      yield* TestClock.adjust(BUDGET);
      assert.deepEqual(fired, [BUDGET], "another generation's request holds nothing here");
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the deadline to another owner while one holds the turn", () =>
    Effect.gen(function* () {
      let suppressed = true;
      const { fired } = yield* startWatch({ suppressed: () => suppressed });

      yield* TestClock.adjust(BUDGET * 3);
      assert.deepEqual(fired, []);
      suppressed = false;
      yield* TestClock.adjust(BUDGET);
      assert.lengthOf(fired, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("ends without failing a turn that settled", () =>
    Effect.gen(function* () {
      let current = true;
      const { fired, watcher } = yield* startWatch({ current: () => current });

      yield* TestClock.adjust(BUDGET - 1);
      current = false;
      yield* TestClock.adjust(1);
      yield* Fiber.await(watcher);
      assert.deepEqual(fired, []);
    }).pipe(Effect.scoped),
  );

  it.effect("starts counting at the watch, not at frames that came before it", () =>
    Effect.gen(function* () {
      const guard = yield* makeCodexTurnSilenceGuard();
      const fired: Array<number> = [];
      guard.observeFrame(GENERATION, frame("turn/started"));
      yield* TestClock.adjust(BUDGET * 2);
      yield* guard
        .watch({
          runtimeGeneration: GENERATION,
          nativeThreadId: THREAD,
          nativeTurnId: "turn-1",
          isCurrent: Effect.succeed(true),
          isSuppressed: Effect.succeed(false),
          onSilent: (silentMs) => Effect.sync(() => void fired.push(silentMs)),
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));

      yield* TestClock.adjust(BUDGET - 1);
      assert.deepEqual(fired, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(fired, [BUDGET]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reports stopped updates after a partial reply, including when the clock has not advanced",
    () =>
      Effect.gen(function* () {
        const guard = yield* makeCodexTurnSilenceGuard();
        const message = yield* Deferred.make<string>();
        const watcher = yield* guard
          .watch({
            runtimeGeneration: GENERATION,
            nativeThreadId: THREAD,
            nativeTurnId: "turn-1",
            isCurrent: Effect.succeed(true),
            isSuppressed: Effect.succeed(false),
            onSilent: (ms, observation) =>
              Deferred.succeed(message, codexTurnSilenceMessage(ms, observation.progressed)).pipe(
                Effect.asVoid,
              ),
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        guard.observeFrame(GENERATION, frame("turn/started"));
        guard.observeFrame(GENERATION, itemFrame("item/started", "reply", "agentMessage"));
        yield* TestClock.adjust(BUDGET);
        yield* Fiber.join(watcher);
        assert.include(
          yield* Deferred.await(message),
          "Codex stopped sending updates for 10 minutes",
        );
      }),
  );

  it("names the wait and the way out in the failure", () => {
    const message = codexTurnSilenceMessage(BUDGET);
    assert.include(message, "10 minutes");
    assert.include(message, "Send the message again");
  });
});
