import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import {
  itemFingerprint,
  recoverSilentCodexTurn,
  makeCodexTurnEvidence,
  makeCodexSilenceFences,
  type SilenceStop,
} from "./CodexSilenceRecovery.ts";

type Input = Parameters<typeof recoverSilentCodexTurn>[0];
type Thread = Effect.Success<Input["read"]>["thread"];
type Turn = Thread["turns"][number];
const message = { id: "reply", type: "agentMessage", text: "hello" } as const;
const running: Turn = { id: "turn", items: [], status: "inProgress", itemsView: "full" };
const command = {
  type: "commandExecution",
  id: "cmd",
  command: "build",
  cwd: "/tmp",
  commandActions: [],
  status: "inProgress",
} as const;
const stopped: Turn = { ...running, status: "interrupted", itemsView: "full" };
const response = (turn: Turn, status: Thread["status"] = { type: "idle" }) => ({
  thread: { id: "thread", turns: [turn], status },
});

function fixture() {
  const events: string[] = [];
  let fence: SilenceStop | undefined;
  const evidence = makeCodexTurnEvidence();
  let reads = 0;
  const input: Input = {
    threadId: "thread",
    turnId: "turn",
    owns: () => true,
    observation: {
      progressed: false,
      unchanged: () => true,
      items: new Map(),
      progress: () => {},
    },
    track: (item) => Effect.sync(() => evidence.observe(item)),
    writers: evidence.writers,
    delivered: () => true,
    observeTerminal: () => Effect.void,
    read: Effect.sync(() => response(reads++ === 0 ? running : stopped)),
    interrupt: (_, sent) =>
      Effect.sync(() => {
        sent();
        events.push("interrupt");
      }),
    completeItem: ({ item }) =>
      evidence.apply(
        item,
        Effect.sync(() => {
          events.push(item.id);
        }),
      ),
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
  return {
    events,
    input,
    evidence,
    terminal: (turn: Turn) => {
      fence!.terminal = { threadId: "thread", turn };
    },
  };
}

it.effect.each(["completed", "failed", "interrupted"] as const)(
  "reconciles missing items before a recovered %s terminal",
  (status) =>
    Effect.gen(function* () {
      const { input, events, evidence } = fixture();
      yield* evidence.apply({ ...message, id: "existing" }, Effect.void);
      yield* recoverSilentCodexTurn({
        ...input,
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

it.effect("holds on every read of an open command, including after a missed start", () =>
  Effect.gen(function* () {
    const { input, events } = fixture();
    const probe = recoverSilentCodexTurn({
      ...input,
      read: Effect.succeed(response({ ...running, items: [command] })),
    });
    assert.equal(yield* probe, "rearm");
    assert.equal(yield* probe, "rearm");
    assert.isTrue(input.writers.has(command.id));
    assert.deepEqual(events, []);
  }),
);

it.effect("a partial interrupted notification does not release a delayed command", () =>
  Effect.gen(function* () {
    const { input, events, terminal, evidence } = fixture();
    const producer = {};
    const fences = makeCodexSilenceFences();
    yield* recoverSilentCodexTurn({
      ...input,
      read: Effect.fail("unavailable"),
      interrupt: (_, sent) =>
        Effect.sync(() => {
          sent();
          evidence.observe(command);
          terminal({ ...stopped, itemsView: "notLoaded" });
        }),
      fail: (confirmed, dropped, incomplete) => {
        fences.hold(producer, "thread", "turn", evidence.writers, incomplete);
        return input.fail(confirmed, dropped, incomplete);
      },
    });
    assert.deepEqual(events, ["fenced", "unconfirmed", "released"]);
    assert.isTrue(fences.blocked(producer, "thread"));
    assert.isFalse(fences.blocked(producer, "sibling"));
    fences.terminal(producer, { threadId: "thread", turn: { ...stopped, items: [command] } });
    assert.isTrue(fences.blocked(producer, "thread"));
    const done = {
      threadId: "thread",
      turnId: "turn",
      item: { ...command, status: "completed" as const },
      completedAtMs: 1,
    };
    fences.completed({}, done);
    fences.completed(producer, { ...done, turnId: "other" });
    assert.isTrue(fences.blocked(producer, "thread"));
    fences.completed(producer, done);
    assert.isFalse(fences.blocked(producer, "thread"));
  }),
);

it.effect.each(["completed", "failed", "interrupted"] as const)(
  "reconciles post-ack %s and missing items",
  (status) =>
    Effect.gen(function* () {
      const { input, events } = fixture();
      let reads = 0;
      const error = { message: "provider error" };
      yield* recoverSilentCodexTurn({
        ...input,
        read: Effect.sync(() =>
          response(reads++ === 0 ? running : { ...stopped, status, items: [message], error }),
        ),
        complete: (payload) => {
          assert.deepEqual(payload.turn.error, error);
          return input.complete(payload);
        },
      });
      assert.deepEqual(events, [
        "fenced",
        "interrupt",
        "reply",
        status === "interrupted" ? "confirmed" : status,
        "released",
      ]);
    }),
);

it.effect.each(["summary", "notLoaded"] as const)(
  "does not settle a %s terminal as authoritative",
  (itemsView) =>
    Effect.gen(function* () {
      const { input, events } = fixture();
      yield* recoverSilentCodexTurn({
        ...input,
        read: Effect.succeed(
          response({ ...stopped, status: "completed", itemsView, items: [message] }),
        ),
      });
      assert.deepEqual(events, ["unconfirmed"]);
    }),
);

it.effect("returns the retained interrupted payload to Stop before the watchdog can fail", () =>
  Effect.gen(function* () {
    const { input, events, terminal } = fixture();
    const observed = yield* Deferred.make<void>();
    const ack = yield* Deferred.make<void>();
    let owns = true;
    const task = yield* recoverSilentCodexTurn({
      ...input,
      owns: () => owns,
      interrupt: (_, sent) =>
        Effect.gen(function* () {
          sent();
          terminal(stopped);
          yield* Deferred.succeed(observed, undefined);
          yield* Deferred.await(ack);
        }),
    }).pipe(Effect.forkChild());
    yield* Deferred.await(observed);
    owns = false;
    yield* Deferred.succeed(ack, undefined);
    yield* Fiber.join(task);
    assert.deepEqual(events, ["fenced", "released", "interrupted"]);
  }),
);

it.effect("marks an undelivered queued prompt dropped without confirming silence", () =>
  Effect.gen(function* () {
    const { input, events } = fixture();
    yield* recoverSilentCodexTurn({
      ...input,
      delivered: () => false,
      fail: (confirmed, dropped, incomplete) => {
        assert.isTrue(dropped);
        return input.fail(confirmed, dropped, incomplete);
      },
    });
    assert.deepEqual(events, ["fenced", "interrupt", "unconfirmed", "released"]);
  }),
);

it.effect(
  "only successful application consumes an item and replay is idempotent across rearm",
  () =>
    Effect.gen(function* () {
      const { input, events, evidence } = fixture();
      yield* evidence.apply(message, Effect.fail("invalid")).pipe(Effect.flip);
      const probe = recoverSilentCodexTurn({
        ...input,
        read: Effect.succeed(response({ ...stopped, status: "completed", items: [message] })),
      });
      yield* probe;
      yield* probe;
      assert.deepEqual(events, ["reply", "completed", "completed"]);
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
