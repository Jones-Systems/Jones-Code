import { assert, it } from "@effect/vitest";
import { CommandId, NodeId, RunId } from "@t3tools/contracts/baseSchemas";
import type { StartBlocker } from "@t3tools/contracts/jones/queuedRunHold";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { sweepHeldQueue } from "../orchestration/HeldQueueExpiry.ts";
import * as ParkedStart from "../orchestration/ParkedStart.ts";
import type { QueueHoldReason } from "../orchestration/QueueHold.ts";
import { makeQueueHoldStore } from "../orchestration/QueueHoldStore.ts";
import {
  complete,
  dispatch,
  harness,
  instanceId,
  read,
  readRun,
  seedThread as seedThreadWith,
  send,
  threadId,
} from "../orchestration/queuedRuns.testkit.ts";
import { buildUserInputRequestRecord } from "../orchestration/userInputRequestRecord.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import * as CheckoutRecovery from "./Recovery.ts";
import * as WaitingWake from "./WaitingWake.ts";

const checkout = { worktreePath: "/missing/feature", branch: "feature" };
const layer = harness("waiting-wake");
const seedThread = seedThreadWith(checkout);

/** What the start service does with a starting wake whose checkout is missing. */
const park = (runId: RunId) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projection = yield* read;
    const run = yield* readRun(runId);
    assert.equal(run.status, "starting");
    const now = yield* DateTime.now;
    const asked = WaitingWake.openQuestion(projection.runtimeRequests, projection.thread);
    const questionId = WaitingWake.nextQuestionId(runId, projection.runtimeRequests);
    const record = buildUserInputRequestRecord({
      command: {
        type: "user_input_request.record",
        commandId: CommandId.make(questionId),
        threadId,
        runId,
        rootNodeId: run.rootNodeId!,
        providerInstanceId: instanceId,
        requestId: questionId,
        requestNodeId: NodeId.make(questionId),
        turnItemId: idAllocator.derive.runSignalTurnItem({ runId, signal: questionId }),
        question: CheckoutRecovery.question({ branch: null, conversationAvailable: true }),
      },
      projection: { ...projection, runtimeRequests: [] },
      now,
      ordinal: 1_000,
      providerTurnId: null,
    });
    if ("error" in record) return yield* Effect.die(record.error);
    const parked = yield* WaitingWake.park({
      eventSink,
      idAllocator,
      run,
      attemptId: run.activeAttemptId!,
      turnItems: projection.turnItems,
      now,
      ...(asked === undefined
        ? {
            question: {
              ...record,
              request: {
                ...record.request,
                responseCapability: {
                  type: "message" as const,
                  checkoutRecovery: { ...checkout, messageId: run.userMessageId },
                },
              },
            },
          }
        : {}),
    });
    assert.isTrue(parked);
    return questionId;
  });

const answer = (requestId: ReturnType<typeof WaitingWake.nextQuestionId>, attempt = "answer") => ({
  type: "runtime-request.respond" as const,
  commandId: CommandId.make(`${attempt}:${requestId}`),
  threadId,
  requestId,
  answers: { [CheckoutRecovery.questionId]: ["conversation"] },
  createdBy: "user" as const,
  creationSource: "web" as const,
});

const waitState = (run: OrchestrationV2Run) =>
  run.status === "queued" && run.queueHeld === true ? "held" : run.status;
const stateOf = (runId: RunId) => Effect.map(readRun(runId), waitState);
const position = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  return yield* sink.latestSequence({ threadId });
});
/** Run-end reactions follow the event stream, so wait there for the state they record. */
const reaches = (runId: RunId, expected: string, afterSequence: number) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.stream({ afterSequence, eventType: "run.updated" }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          waitState(event.payload) === expected,
      ),
      Stream.take(1),
      Stream.runDrain,
    );
  });
const requestStates = Effect.map(read, ({ runtimeRequests }) =>
  runtimeRequests.map(({ id, status }) => [id, status]),
);
const holds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return makeQueueHoldStore(sql, makeJonesTablePresence(sql));
});
const holdReason = (runId: RunId) =>
  Effect.gen(function* () {
    return (yield* (yield* holds).get([runId])).get(runId)?.reason;
  });

it.live("the owner's choice starts the waiting wake's own run once", () =>
  Effect.gen(function* () {
    yield* seedThread;
    const wake = yield* send("wake");
    const questionId = yield* park(wake.id);
    assert.equal(yield* stateOf(wake.id), "held");
    assert.equal(yield* holdReason(wake.id), "checkout");

    yield* dispatch(answer(questionId));
    assert.equal(yield* stateOf(wake.id), "starting");
    assert.isTrue((yield* dispatch(answer(questionId))).replayed);
    yield* dispatch(answer(questionId, "again")).pipe(Effect.flip);

    const { runs, messages } = yield* read;
    assert.deepEqual(
      runs.map((run) => run.id),
      [wake.id],
    );
    assert.deepEqual(
      messages.map(({ id, createdBy, senderThreadId }) => ({ id, createdBy, senderThreadId })),
      [{ id: wake.userMessageId, createdBy: "agent", senderThreadId: threadId }],
    );
    assert.deepEqual(messages[0]?.context?.checkoutRecovery, {
      requestId: questionId,
      choice: "conversation",
    });
    assert.deepEqual(yield* requestStates, [[questionId, "resolved"]]);
    assert.isUndefined(yield* holdReason(wake.id));
  }).pipe(Effect.provide(layer)),
);

it.live("one question covers later wakes, which follow once the recovered run completes", () =>
  Effect.gen(function* () {
    yield* seedThread;
    const first = yield* send("first-wake");
    const questionId = yield* park(first.id);
    const second = yield* send("second-wake");
    yield* park(second.id);
    assert.deepEqual(yield* requestStates, [[questionId, "pending"]]);

    yield* dispatch(answer(questionId));
    assert.equal(yield* stateOf(second.id), "held");
    const before = yield* position;
    yield* complete(first.id);
    yield* reaches(second.id, "starting", before);
    assert.lengthOf((yield* read).messages, 2);
  }).pipe(Effect.provide(layer)),
);

it.live("a message queued behind the wake waits with it and keeps its place", () =>
  Effect.gen(function* () {
    yield* seedThread;
    const active = yield* send("active", "the owner");
    const wake = yield* send("wake");
    const typed = yield* send("typed", "the owner");
    const before = yield* position;
    yield* complete(active.id);
    yield* reaches(wake.id, "starting", before);
    const questionId = yield* park(wake.id);
    yield* reaches(typed.id, "held", before);
    assert.equal(yield* holdReason(typed.id), "checkout");

    yield* dispatch(answer(questionId));
    assert.equal(yield* stateOf(wake.id), "starting");
    yield* complete(wake.id);
    yield* reaches(typed.id, "starting", before);
  }).pipe(Effect.provide(layer)),
);

it.live("a wake released without an answer closes its question and can ask again", () =>
  Effect.gen(function* () {
    yield* seedThread;
    const wake = yield* send("wake");
    const questionId = yield* park(wake.id);
    yield* dispatch({ type: "queue.resume", commandId: CommandId.make("resume"), threadId });
    assert.equal(yield* stateOf(wake.id), "starting");
    assert.deepEqual(yield* requestStates, [[questionId, "cancelled"]]);

    const nextId = yield* park(wake.id);
    assert.equal(nextId, `${questionId}:2`);
    assert.deepEqual(yield* requestStates, [
      [questionId, "cancelled"],
      [nextId, "pending"],
    ]);
  }).pipe(Effect.provide(layer)),
);

it.live.each([
  { label: "cancelling the wake", type: "queued-run.cancel" },
  { label: "settling the thread", type: "thread.settle" },
] as const)("$label ends the wait and closes its question", ({ type }) =>
  Effect.gen(function* () {
    yield* seedThread;
    const wake = yield* send("wake");
    const questionId = yield* park(wake.id);
    const command = { commandId: CommandId.make("end"), threadId };
    yield* dispatch(
      type === "thread.settle" ? { ...command, type } : { ...command, type, runId: wake.id },
    );
    assert.equal(yield* stateOf(wake.id), "cancelled");
    assert.deepEqual(yield* requestStates, [[questionId, "cancelled"]]);
    yield* dispatch(answer(questionId)).pipe(Effect.flip);
  }).pipe(Effect.provide(layer)),
);

it.live("after a Stop only the owner's choice releases the waiting wake", () =>
  Effect.gen(function* () {
    yield* seedThread;
    const wake = yield* send("wake");
    const questionId = yield* park(wake.id);
    yield* dispatch({ type: "thread.stop", commandId: CommandId.make("stop"), threadId });
    assert.equal(yield* holdReason(wake.id), "stop");

    const typed = yield* send("typed", "the owner");
    const later = yield* send("later", "the owner");
    const before = yield* position;
    yield* complete(typed.id);
    // The reaction that starts the next message is the one that would release the wake.
    yield* reaches(later.id, "starting", before);
    assert.equal(yield* stateOf(wake.id), "held");
    yield* dispatch(answer(questionId));
    assert.equal(yield* stateOf(wake.id), "queued");
    yield* complete(later.id);
    yield* reaches(wake.id, "starting", before);
  }).pipe(Effect.provide(layer)),
);

it.live("neither a restart nor the queue expiry drops a waiting wake", () =>
  Effect.gen(function* () {
    yield* seedThread;
    const wake = yield* send("wake");
    yield* park(wake.id);
    const store = yield* holds;
    const heldAt = yield* DateTime.now;
    yield* store.record([{ runId: wake.id, threadId, reason: "restart", heldAt }]);
    assert.equal(yield* holdReason(wake.id), "checkout");
    assert.deepEqual(yield* sweepHeldQueue({ expiryMs: 0 }), {
      cancelled: [],
      kept: 0,
      failed: 0,
    });
    assert.equal(yield* stateOf(wake.id), "held");

    yield* store.record([{ runId: wake.id, threadId, reason: "stop", heldAt }]);
    assert.lengthOf((yield* sweepHeldQueue({ expiryMs: 0 })).cancelled, 1);
  }).pipe(Effect.provide(layer)),
);

it.live("a server restart leaves a refused start for the user, and keeps why it waits", () =>
  Effect.gen(function* () {
    yield* seedThread;
    const { id } = yield* send("wake");
    const store = yield* holds;
    const heldAt = yield* DateTime.now;
    yield* store.record([{ runId: id, threadId, reason: "start_wait:writer", heldAt }]);
    yield* store.record([{ runId: id, threadId, reason: "restart", heldAt }]);
    assert.equal(yield* holdReason(id), "start_wait:writer");
    yield* store.endStartWaits();
    assert.equal(yield* holdReason(id), "start_held:writer");
  }).pipe(Effect.provide(layer)),
);

/** A queue the waits read, with one parked run and whatever a case puts beside it. */
const parkedQueue = Effect.fn("parkedQueue")(function* (blocker: StartBlocker) {
  const parked = RunId.make("parked");
  const entry = (id: RunId, ordinal: number, queueHeld = true) =>
    ({
      id,
      threadId,
      ordinal,
      status: "queued",
      queueHeld,
      providerInstanceId: instanceId,
    }) as OrchestrationV2Run;
  const heldAt = yield* DateTime.now;
  const queue = {
    thread: {
      archivedAt: null,
      deletedAt: null,
      modelSelection: { instanceId, model: "synthetic" },
    } as ParkedStart.ParkedQueue["thread"],
    runs: [entry(parked, 1)],
    holds: new Map([[parked, { reason: `start_wait:${blocker}` as QueueHoldReason, heldAt }]]),
    messageUpdatedAt: 1,
    clear: false,
  };
  const starts: Array<ReadonlyArray<RunId>> = [];
  const waits: ParkedStart.StartWaits = yield* ParkedStart.makeStartWaits({
    withLock: (_threadId, work) => work,
    read: () => Effect.sync(() => ({ ...queue, holds: new Map(queue.holds) })),
    hold: (runs, reason) =>
      Effect.map(DateTime.now, (now) => {
        for (const run of runs) queue.holds.set(run.id, { reason, heldAt: now });
      }),
    cleared: () => Effect.sync(() => queue.clear),
    // The blocker refuses each start until the case clears it, and the run is parked again.
    start: (runs) =>
      Effect.suspend(() => {
        starts.push(runs.map((run) => run.id));
        if (!queue.clear) return waits.begin(threadId, parked);
        queue.runs = queue.runs.map((run) =>
          runs.includes(run) ? { ...run, status: "completed", queueHeld: false } : run,
        );
        return Effect.void;
      }),
  });
  const reason = () => queue.holds.get(parked)?.reason;
  yield* waits.begin(threadId, parked);
  return { queue, starts, waits, parked, entry, reason };
});

it.effect("a refused start is tried for 30 minutes, then stays held for the user", () =>
  Effect.gen(function* () {
    const { queue, starts, reason } = yield* parkedQueue("writer");
    yield* TestClock.adjust("29 minutes");
    const tried = starts.length;
    assert.isAbove(tried, 5);
    assert.isBelow(tried, 40);
    assert.equal(reason(), "start_wait:writer");
    yield* TestClock.adjust("2 minutes");
    assert.equal(reason(), "start_held:writer");
    const last = starts.length;
    queue.clear = true;
    yield* TestClock.adjust("1 hour");
    assert.lengthOf(starts, last);
  }).pipe(Effect.scoped),
);

it.effect("a blocker the server can read starts nothing until it clears", () =>
  Effect.gen(function* () {
    const { queue, starts, waits, parked } = yield* parkedQueue("subagents");
    yield* TestClock.adjust("10 minutes");
    assert.deepEqual(starts, []);
    queue.clear = true;
    waits.recheck(threadId, ["writer"]);
    yield* TestClock.adjust("1 second");
    assert.deepEqual(starts, []);
    waits.recheck(threadId, ["subagents"]);
    yield* TestClock.adjust("1 second");
    assert.deepEqual(starts, [[parked]]);
    yield* TestClock.adjust("1 hour");
    assert.lengthOf(starts, 1);
  }).pipe(Effect.scoped),
);

it.effect.each(["edited", "archived", "another provider", "stopped", "goal"] as const)(
  "nothing starts by itself after the wait ends: %s",
  (ended) =>
    Effect.gen(function* () {
      const { queue, starts, waits, parked, reason } = yield* parkedQueue("subagents");
      const now = yield* DateTime.now;
      const expected =
        ended === "stopped" ? "stop" : `start_held:${ended === "goal" ? ended : "subagents"}`;
      if (ended === "edited") queue.messageUpdatedAt = 2;
      if (ended === "archived") queue.thread = { ...queue.thread, archivedAt: now };
      if (ended === "another provider")
        queue.thread = {
          ...queue.thread,
          modelSelection: { instanceId: ProviderInstanceId.make("other"), model: "synthetic" },
        };
      if (ended === "stopped") queue.holds.set(parked, { reason: "stop", heldAt: now });
      if (ended === "goal") {
        queue.holds.set(parked, { reason: "start_held:goal", heldAt: now });
        yield* waits.begin(threadId, parked);
      }
      queue.clear = true;
      yield* TestClock.adjust("1 hour");
      assert.deepEqual(starts, []);
      assert.equal(reason(), expected);
    }).pipe(Effect.scoped),
);

it.effect.each(["moved", "edited, then moved"] as const)(
  "an account move is not an edit, and an edit before it still ends the wait: %s",
  (changed) =>
    Effect.gen(function* () {
      const { queue, starts, waits, parked, reason } = yield* parkedQueue("subagents");
      if (changed !== "moved") queue.messageUpdatedAt = 2;
      yield* waits.keepThroughMove(
        threadId,
        Effect.sync(() => void (queue.messageUpdatedAt = 3)),
      );
      yield* TestClock.adjust("2 minutes");
      assert.equal(reason(), changed === "moved" ? "start_wait:subagents" : "start_held:subagents");
      queue.clear = true;
      yield* TestClock.adjust("2 minutes");
      assert.deepEqual(starts, changed === "moved" ? [[parked]] : []);
    }).pipe(Effect.scoped),
);

it.effect("an edit after an account move ends the wait", () =>
  Effect.gen(function* () {
    const { queue, starts, waits, reason } = yield* parkedQueue("subagents");
    yield* waits.keepThroughMove(
      threadId,
      Effect.sync(() => void (queue.messageUpdatedAt = 2)),
    );
    queue.messageUpdatedAt = 3;
    queue.clear = true;
    yield* TestClock.adjust("2 minutes");
    assert.deepEqual(starts, []);
    assert.equal(reason(), "start_held:subagents");
  }).pipe(Effect.scoped),
);

it.effect.each(["stop", "restart", "provider_failure"] as const)(
  "a cleared start takes only what was sent behind it, never work held by: %s",
  (earlier) =>
    Effect.gen(function* () {
      const { queue, starts, parked, entry } = yield* parkedQueue("subagents");
      const behind = RunId.make("behind");
      const sentLater = RunId.make("sent-later");
      queue.runs = [...queue.runs, entry(behind, 2), entry(sentLater, 3)];
      const now = yield* DateTime.now;
      queue.holds.set(behind, { reason: earlier, heldAt: now });
      queue.holds.set(sentLater, { reason: "inherited", heldAt: now });
      queue.clear = true;
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(starts, [[parked]]);
      assert.equal(queue.holds.get(behind)?.reason, earlier);
    }).pipe(Effect.scoped),
);

it.effect("messages sent during the wait follow the parked one, in order", () =>
  Effect.gen(function* () {
    const { queue, starts, parked, entry } = yield* parkedQueue("subagents");
    const [second, third] = [RunId.make("second"), RunId.make("third")];
    queue.runs = [...queue.runs, entry(second, 2), entry(third, 3)];
    const now = yield* DateTime.now;
    for (const id of [second, third]) queue.holds.set(id, { reason: "inherited", heldAt: now });
    queue.clear = true;
    yield* TestClock.adjust("1 minute");
    assert.deepEqual(starts, [[parked, second, third]]);
  }).pipe(Effect.scoped),
);
