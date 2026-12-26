import { assert, it } from "@effect/vitest";
import { CommandId, NodeId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { sweepHeldQueue } from "../orchestration/HeldQueueExpiry.ts";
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
