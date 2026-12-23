import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  RunId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { sweepHeldQueue } from "../orchestration/HeldQueueExpiry.ts";
import { makeQueueHoldStore } from "../orchestration/QueueHoldStore.ts";
import { buildUserInputRequestRecord } from "../orchestration/userInputRequestRecord.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { workModeFixture } from "../workMode/Fixtures.testkit.ts";
import * as CheckoutRecovery from "./Recovery.ts";
import * as WaitingWake from "./WaitingWake.ts";

// The real decider, SQL projection, receipts and run-end reactions. No provider opens: each test
// plays the start service by parking the run it would have parked, and the provider by ending runs.
const fixture = workModeFixture();
const threadId = fixture.thread.id;
const instanceId = fixture.thread.providerInstanceId;
const checkout = { worktreePath: "/missing/feature", branch: "feature" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process is needed to wait for a checkout"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layer = Layer.mergeAll(
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
  ProviderReplayHarness.layerWithRegistryAndServices(
    { name: "waiting-wake" },
    ProviderAdapterRegistry.layerSingle(adapter),
    { runEffectWorker: false, recoverOnStartup: false },
  ),
);

const seedThread = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make("seed-thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          ...fixture.thread,
          ...checkout,
          activeProviderThreadId: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    ],
  });
});

const read = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.getThreadProjection(threadId);
});
const dispatch = (command: OrchestrationV2ServerCommand) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) => orchestrator.dispatch(command));

const send = (name: string, from: "another thread" | "the owner" = "another thread") =>
  Effect.gen(function* () {
    const messageId = MessageId.make(name);
    yield* dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${name}`),
      threadId,
      messageId,
      text: name,
      attachments: [],
      ...(from === "the owner"
        ? { createdBy: "user" as const, creationSource: "web" as const }
        : {
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
            senderThreadId: threadId,
          }),
      dispatchMode: { type: "queue_after_active" },
    });
    const run = (yield* read).runs.find((candidate) => candidate.userMessageId === messageId);
    return run ?? (yield* Effect.die(`No run was recorded for ${name}`));
  });

/** What the start service does with a starting wake whose checkout is missing. */
const park = (runId: RunId) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projection = yield* read;
    const run = projection.runs.find((candidate) => candidate.id === runId)!;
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

let ended = 0;
/** What a provider's finished turn records, as far as the queue reads it. */
const complete = (runId: RunId) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const run = (yield* read).runs.find((candidate) => candidate.id === runId)!;
    assert.equal(run.status, "starting");
    ended += 1;
    const event: OrchestrationV2DomainEvent = {
      id: EventId.make(`completed:${ended}`),
      type: "run.updated",
      threadId,
      runId,
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: now, completedAt: now },
    };
    yield* sink.write({ events: [event] });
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

const waitState = (run: OrchestrationV2Run | undefined) =>
  run?.status === "queued" && run.queueHeld === true ? "held" : run?.status;
const stateOf = (runId: RunId) =>
  Effect.map(read, ({ runs }) => waitState(runs.find((candidate) => candidate.id === runId)));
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
