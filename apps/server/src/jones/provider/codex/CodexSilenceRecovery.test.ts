import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { itemFingerprint, recoverSilentCodexTurn } from "./CodexSilenceRecovery.ts";

type Input = Parameters<typeof recoverSilentCodexTurn>[0];
type Thread = Effect.Success<Input["read"]>["thread"];
type Turn = Thread["turns"][number];
const message = { id: "reply", type: "agentMessage", text: "hello" } as const;
const running: Turn = { id: "turn", items: [], status: "inProgress" };
const stopped: Turn = { ...running, status: "interrupted", itemsView: "full" };
const response = (turn: Turn, status: Thread["status"] = { type: "idle" }) => ({
  thread: { id: "thread", turns: [turn], status },
});

function fixture() {
  const events: string[] = [];
  let fence: Deferred.Deferred<void> | undefined;
  let reads = 0;
  const input: Input = {
    threadId: "thread",
    turnId: "turn",
    owns: () => true,
    observation: {
      progressed: false,
      unchanged: () => true,
      items: new Map(),
      completed: new Set(),
    },
    read: Effect.sync(() => response(reads++ === 0 ? running : stopped)),
    interrupt: (_, sent) =>
      Effect.sync(() => {
        sent();
        events.push("interrupt");
      }),
    completeItem: ({ item }) =>
      Effect.sync(() => {
        events.push(item.id);
      }),
    complete: ({ turn }) =>
      Effect.sync(() => {
        events.push(turn.status);
      }),
    fence: (proof) => {
      fence = proof;
      events.push(proof ? "fenced" : "released");
    },
    fail: (confirmed) =>
      Effect.sync(() => {
        events.push(confirmed ? "confirmed" : "unconfirmed");
      }),
  };
  return { events, input, terminal: () => Deferred.succeed(fence!, undefined) };
}

it.effect.each(["completed", "failed", "interrupted"] as const)(
  "reconciles missing items before a recovered %s terminal",
  (status) =>
    Effect.gen(function* () {
      const { input, events } = fixture();
      yield* recoverSilentCodexTurn({
        ...input,
        observation: { ...input.observation, completed: new Set(["existing"]) },
        read: Effect.succeed(
          response({ ...running, status, items: [{ ...message, id: "existing" }, message] }),
        ),
      });
      assert.deepEqual(events, ["reply", status]);
    }),
);

it.effect("rearms on changed item content, then stops only after a stale read and proof", () =>
  Effect.gen(function* () {
    const { input, events } = fixture();
    input.observation.items.set("reply", itemFingerprint({ ...message, text: "hel" }));
    const updated = response({ ...running, items: [message] });
    assert.equal(
      yield* recoverSilentCodexTurn({ ...input, read: Effect.succeed(updated) }),
      "rearm",
    );
    assert.deepEqual(events, []);
    let reads = 0;
    yield* recoverSilentCodexTurn({
      ...input,
      read: Effect.sync(() => (reads++ === 0 ? updated : response(stopped))),
    });
    assert.deepEqual(events, ["fenced", "interrupt", "confirmed", "released"]);
  }),
);

it.effect.each(["waitingOnApproval", "waitingOnUserInput"] as const)("holds on %s", (flag) =>
  Effect.gen(function* () {
    const { input, events } = fixture();
    assert.equal(
      yield* recoverSilentCodexTurn({
        ...input,
        read: Effect.succeed(response(running, { type: "active", activeFlags: [flag] })),
      }),
      "rearm",
    );
    assert.deepEqual(events, []);
  }),
);

it.effect.each(["Stop", "new activity"] as const)("rechecks %s after the read", (race) =>
  Effect.gen(function* () {
    const { input, events } = fixture();
    let current = true;
    yield* recoverSilentCodexTurn({
      ...input,
      read: Effect.sync(() => {
        current = false;
        return response(running);
      }),
      owns: () => race !== "Stop" || current,
      observation: { ...input.observation, unchanged: () => race !== "new activity" || current },
    });
    assert.deepEqual(events, []);
  }),
);

it.effect("accepts a native interrupt terminal when readback stalls", () =>
  Effect.gen(function* () {
    const { input, events, terminal } = fixture();
    yield* recoverSilentCodexTurn({
      ...input,
      read: Effect.fail("unavailable"),
      interrupt: (_, sent) => {
        sent();
        return terminal();
      },
    });
    assert.deepEqual(events, ["fenced", "confirmed", "released"]);
  }),
);

it.effect.each([
  "open tool",
  "other turn",
  "no read",
  "partial",
  "interrupt timeout",
  "interrupt rejection",
] as const)("requires writer proof even after a successful probe or interrupt (%s)", (mode) =>
  Effect.gen(function* () {
    const { input, events } = fixture();
    let reads = 0;
    const turn: Turn =
      mode === "other turn"
        ? { ...stopped, id: "another" }
        : mode === "partial"
          ? { ...stopped, itemsView: "summary" }
          : mode === "open tool"
            ? {
                ...stopped,
                items: [
                  {
                    type: "dynamicToolCall",
                    id: "tool",
                    tool: "write",
                    arguments: {},
                    status: "inProgress",
                  },
                ],
              }
            : stopped;
    const result = yield* recoverSilentCodexTurn({
      ...input,
      read:
        mode === "no read"
          ? Effect.never
          : Effect.sync(() => response(reads++ === 0 ? running : turn)),
      interrupt: (_, sent) => {
        sent();
        return mode === "interrupt timeout"
          ? Effect.never
          : mode === "interrupt rejection"
            ? Effect.fail("refused")
            : Effect.void;
      },
    }).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("31 seconds");
    yield* Fiber.join(result);
    assert.deepEqual(events, ["fenced", "unconfirmed", "released"]);
  }),
);
