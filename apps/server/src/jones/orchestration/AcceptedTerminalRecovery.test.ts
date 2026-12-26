/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it, describe } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { SqliteReaderAdmissionError } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlError from "effect/sql/SqlError";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderEventIngestor from "../../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as SupersededTerminalTrace from "./SupersededTerminalTrace.ts";
import {
  isAdmissionUnavailable,
  isTransientLocalStorageFailure,
  makeTerminalPublisher,
  recoverAcceptedTerminal,
  makeTerminalNormalizer,
} from "./AcceptedTerminalRecovery.ts";
import * as Arbitrary from "effect/Arbitrary";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const driver = ProviderDriverKind.make("codex");
const threadId = ThreadId.make("thread:accepted-terminal");
const runId = RunId.make("run:accepted-terminal");
const attemptId = RunAttemptId.make("attempt:accepted-terminal");
const providerThreadId = ProviderThreadId.make("provider-thread:accepted-terminal");
const providerTurnId = ProviderTurnId.make("provider-turn:accepted-terminal");
const providerSessionId = ProviderSessionId.make("session:accepted-terminal");
const providerInstanceId = ProviderInstanceId.make("codex");
const nodeId = NodeId.make("node:accepted-terminal");
const now = DateTime.makeUnsafe("2026-11-11T23:00:00Z");
const admission = () => new SqliteReaderAdmissionError({ reason: "queue-timeout" });
const busy = () =>
  new EventSink.EventSinkWriteError({
    eventCount: 1,
    cause: new SqlError.SqlError({ reason: new SqlError.LockTimeoutError({ cause: null }) }),
  });
const terminal = {
  type: "turn.terminal",
  driver,
  providerThreadId,
  providerTurnId,
  runOrdinal: 1,
  status: "completed",
  failure: null,
  threadDisposition: "reusable",
  providerTurn: {
    id: providerTurnId,
    providerThreadId,
    nodeId,
    runAttemptId: attemptId,
    nativeTurnRef: { driver, nativeId: "original-native-turn", strength: "strong" },
    ordinal: 1,
    status: "completed",
    startedAt: now,
    completedAt: now,
  },
} satisfies Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: "turn.terminal" }>;
const thread: OrchestrationV2AppThread = {
  id: threadId,
  projectId: ProjectId.make("project:accepted-terminal"),
  title: "Accepted terminal",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "synthetic" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  branchPullRequest: null,
  activeOrderKey: null,
  activeProviderThreadId: providerThreadId,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
};
const run: OrchestrationV2Run = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection: thread.modelSelection,
  providerThreadId,
  userMessageId: MessageId.make("message:accepted-terminal"),
  rootNodeId: nodeId,
  activeAttemptId: attemptId,
  status: "running",
  requestedAt: now,
  startedAt: now,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
};
const event = (id: string, payload: OrchestrationV2Run): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type: "run.updated",
  threadId,
  runId,
  occurredAt: now,
  payload,
});
const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const sinkLayer = EventSink.layer.pipe(Layer.provide(stores));
const databaseLayer = Layer.mergeAll(stores, sinkLayer);
const seed = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({
    events: [
      {
        id: EventId.make("event:accepted-thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
      event("event:accepted-run", run),
    ],
  });
});

it.effect.each([5, 6, 261, 262])(
  "only native busy/locked code %s authorizes storage retry",
  (errcode) =>
    Effect.sync(() => {
      assert.isTrue(isAdmissionUnavailable(Cause.fail({ cause: admission() })));
      assert.isTrue(isTransientLocalStorageFailure(Cause.die({ cause: { errcode } })));
      assert.isFalse(isTransientLocalStorageFailure({ errno: 5 }));
      assert.isFalse(
        isTransientLocalStorageFailure({ cause: new Error("SQLITE_BUSY queue-timeout") }),
      );
      for (const code of [10, 13, 19])
        assert.isFalse(isTransientLocalStorageFailure({ cause: { errcode: code } }));
    }),
);

it.effect.each([1, 3])(
  "real normalization retries only pending-input read admission (%s failures)",
  (failures) => {
    let reads = 0;
    let writes = 0;
    const dependencies = Layer.mergeAll(
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getCatalogSource: () => undefined,
      }),
      layerIdAllocatorWithRandom,
      ThreadCommandExecutor.layer,
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      Layer.mock(EventSink.EventSinkV2)({
        supersededTerminalTrace: SupersededTerminalTrace.make(),
        write: () =>
          Effect.sync(() => {
            writes++;
            return [];
          }),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        // A terminal compares itself with the stored turn first; none is stored here.
        getThreadRecords: () => Effect.succeed({ providerTurns: [] }) as never,
        getPendingNativeRequests: () =>
          Effect.suspend(() =>
            ++reads <= failures
              ? Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({ threadId, cause: admission() }),
                )
              : Effect.succeed({ runtimeRequests: [], nodes: [], turnItems: [] }),
          ),
      }),
    );
    return Effect.gen(function* () {
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const result = yield* ingestor
        .ingestNormalized({
          providerSessionId,
          providerInstanceId,
          threadId,
          runId,
          nodeId,
          event: { type: "provider_turn.updated", driver, providerTurn: terminal.providerTurn },
        })
        .pipe(Effect.exit);
      assert.equal(reads, failures === 1 ? 2 : 3);
      assert.equal(writes, failures === 1 ? 1 : 0);
      assert.equal(Exit.isSuccess(result), failures === 1);
    }).pipe(Effect.provide(ProviderEventIngestor.layer.pipe(Layer.provide(dependencies))));
  },
);

it.effect("a model read after subagent publication retries only the read and writes once", () => {
  let reads = 0;
  let writes = 0;
  const dependencies = Layer.mergeAll(
    Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      getCatalogSource: () => undefined,
    }),
    layerIdAllocatorWithRandom,
    ThreadCommandExecutor.layer,
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(EventSink.EventSinkV2)({
      supersededTerminalTrace: SupersededTerminalTrace.make(),
      write: (input) =>
        Effect.sync(() => {
          writes++;
          return input.events.map((event, index) => ({
            event,
            sequence: index + 1,
            commandId: null,
          }));
        }),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThread: () =>
        Effect.suspend(() =>
          ++reads === 1
            ? Effect.fail(
                new ProjectionStore.ProjectionStoreReadError({ threadId, cause: admission() }),
              )
            : Effect.succeed(thread),
        ),
    }),
  );
  return Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    yield* ingestor.ingestNormalized({
      providerSessionId,
      providerInstanceId,
      threadId,
      runId,
      nodeId,
      event: {
        type: "subagent.updated",
        driver,
        subagent: {
          id: NodeId.make("node:accepted-child"),
          threadId,
          runId,
          parentNodeId: nodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: null,
          childThreadId: threadId,
          nativeTaskRef: null,
          prompt: "Synthetic task",
          title: null,
          model: thread.modelSelection.model,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      },
    });
    assert.equal(writes, 1);
    // The model read fails once and retries; the resumed-subagent unsettle check
    // (as upstream now does) then reads the still-unsettled child thread once.
    assert.equal(reads, 3);
  }).pipe(Effect.provide(ProviderEventIngestor.layer.pipe(Layer.provide(dependencies))));
});

it.effect(
  "uncertain terminal commit is read back exactly once with one checkpoint and one settlement publication",
  () => {
    let writes = 0;
    let publications = 0;
    let readbacks = 0;
    const uncertainSink = Layer.effect(
      EventSink.EventSinkV2,
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        return EventSink.EventSinkV2.of({
          ...sink,
          readByCommandId: (input) =>
            Stream.unwrap(
              Effect.sync(() =>
                ++readbacks === 1
                  ? Stream.fail(
                      new EventSink.EventSinkStreamError({ threadId, cause: admission() }),
                    )
                  : sink.readByCommandId(input),
              ),
            ),
          writeIfRunCurrent: (input) => {
            writes++;
            return sink.writeIfRunCurrent(input).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  publications++;
                }),
              ),
              Effect.andThen(Effect.fail(busy())),
            );
          },
        });
      }),
    ).pipe(Layer.provide(sinkLayer));
    return Effect.gen(function* () {
      yield* seed;
      const publish = yield* makeTerminalPublisher;
      const request = {
        type: "current" as const,
        input: {
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "running" as const,
          events: [
            event("event:accepted-original", { ...run, status: "waiting" }),
            {
              id: EventId.make("event:accepted-turn"),
              type: "provider-turn.updated" as const,
              threadId,
              runId,
              occurredAt: now,
              payload: terminal.providerTurn,
            },
          ],
          effects: [
            {
              id: "effect:checkpoint.capture:accepted",
              commandId: CommandId.make("command:checkpoint:accepted"),
              threadId,
              request: {
                type: "checkpoint.capture" as const,
                runId,
                scopeId: CheckpointScopeId.make("scope:accepted"),
              },
            },
          ],
        },
      };
      const first = yield* publish(terminal, "finalization", request).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(first));
      const unavailable = yield* publish(terminal, "finalization", request).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(unavailable));
      assert.equal(writes, 1);
      const recovered = yield* publish(terminal, "finalization", {
        ...request,
        input: {
          ...request.input,
          events: [event("event:must-not-replace-original", { ...run, status: "failed" })],
        },
      });
      assert.isTrue(recovered.committed);
      assert.equal(recovered.storedEvents[0]?.event.id, EventId.make("event:accepted-original"));
      assert.equal(writes, 1);
      assert.equal(publications, 1);
      assert.equal(readbacks, 2);
      const storedTurn = recovered.storedEvents.find(
        (row) => row.event.type === "provider-turn.updated",
      );
      assert.equal(
        storedTurn?.event.type === "provider-turn.updated"
          ? storedTurn.event.payload.nativeTurnRef?.nativeId
          : null,
        "original-native-turn",
      );
      const sql = yield* SqlClient.SqlClient;
      const effects = yield* sql<{
        readonly count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_v2_effect_outbox WHERE effect_id = 'effect:checkpoint.capture:accepted'`;
      assert.equal(effects[0]?.count, 1);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.equal(
        (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]?.status,
        "waiting",
      );
    }).pipe(Effect.provide(Layer.mergeAll(stores, uncertainSink)));
  },
);

it.effect(
  "terminal ingestion reconciles its original cleanup even when a fresh pending-input read would be empty",
  () => {
    let reads = 0;
    let writes = 0;
    const questionNodeId = NodeId.make("node:accepted-question");
    const requestId = RuntimeRequestId.make("request:accepted-question");
    // The question is pending in the store, so the sink's cancellation guard keeps its cleanup.
    const question = {
      request: {
        id: requestId,
        nodeId: questionNodeId,
        providerTurnId,
        nativeRequestRef: null,
        kind: "user_input" as const,
        status: "pending" as const,
        responseCapability: { type: "live" as const, providerSessionId },
        createdAt: now,
        resolvedAt: null,
      },
      node: {
        id: questionNodeId,
        threadId,
        runId,
        parentNodeId: nodeId,
        rootNodeId: nodeId,
        kind: "user_input_request" as const,
        status: "waiting" as const,
        countsForRun: false,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    };
    const uncertainSink = Layer.effect(
      EventSink.EventSinkV2,
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        return EventSink.EventSinkV2.of({
          ...sink,
          writeIfRunCurrent: (input) => {
            writes++;
            return sink.writeIfRunCurrent(input).pipe(Effect.andThen(Effect.fail(busy())));
          },
        });
      }),
    ).pipe(Layer.provide(sinkLayer));
    const dependencies = Layer.mergeAll(
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getCatalogSource: () => undefined,
      }),
      layerIdAllocatorWithRandom,
      ThreadCommandExecutor.layer,
      Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      uncertainSink,
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        // The seed stores no provider turn, so the root turn's terminal has none to end.
        getThreadRecords: () => Effect.succeed({ providerTurns: [] }) as never,
        // Only the first read sees the question: its pending request and that request's node.
        getPendingNativeRequests: () =>
          Effect.sync(() => {
            const first = ++reads === 1;
            return {
              runtimeRequests: first ? [question.request] : [],
              turnItems: [],
              nodes: first ? [question.node] : [],
            };
          }),
      }),
    );
    const ingestorLayer = ProviderEventIngestor.layer.pipe(Layer.provide(dependencies));
    return Effect.gen(function* () {
      yield* seed;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("event:accepted-question-request"),
            type: "runtime-request.updated",
            threadId,
            runId,
            nodeId: questionNodeId,
            occurredAt: now,
            payload: question.request,
          },
          {
            id: EventId.make("event:accepted-question-node"),
            type: "node.updated",
            threadId,
            runId,
            nodeId: questionNodeId,
            occurredAt: now,
            payload: question.node,
          },
        ],
      });
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const input = {
        providerSessionId,
        providerInstanceId,
        threadId,
        runId,
        nodeId,
        event: terminal,
        writeIfRunCurrent: {
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "running" as const,
        },
      };
      const captured = yield* ingestor.captureTerminal(input);
      assert.isTrue(Exit.isFailure(yield* captured.publish.pipe(Effect.exit)));
      const recovered = yield* captured.publish;
      assert.equal(reads, 1);
      assert.equal(writes, 1);
      assert.deepEqual(
        recovered.map(({ event }) =>
          event.type === "runtime-request.updated" || event.type === "node.updated"
            ? [event.type, event.payload.status]
            : [event.type, null],
        ),
        [
          ["runtime-request.updated", "cancelled"],
          ["node.updated", "cancelled"],
        ],
      );
    }).pipe(Effect.provide(Layer.mergeAll(databaseLayer, ingestorLayer)));
  },
);

it.effect.each(["Stop", "successor"] as const)(
  "the real current-attempt guard ends recovery after %s commits",
  (race) =>
    Effect.gen(function* () {
      yield* seed;
      const sink = yield* EventSink.EventSinkV2;
      const publish = yield* makeTerminalPublisher;
      const request = {
        type: "current" as const,
        input: {
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "running" as const,
          events: [event("event:accepted-stale", { ...run, status: "waiting" })],
        },
      };
      const changed: OrchestrationV2Run =
        race === "Stop"
          ? { ...run, status: "cancelled", completedAt: now }
          : { ...run, activeAttemptId: RunAttemptId.make("attempt:successor") };
      yield* sink.write({ events: [event("event:accepted-new-owner", changed)] });
      const result = yield* publish(terminal, "finalization", request);
      assert.isFalse(result.committed);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.deepEqual(
        (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]?.activeAttemptId,
        changed.activeAttemptId,
      );
      assert.equal(
        (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]?.status,
        changed.status,
      );
    }).pipe(Effect.provide(databaseLayer)),
);

it.effect(
  "persistent transient recovery uses the existing backoff and shutdown interrupts it",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const retried = yield* Deferred.make<void>();
      const third = yield* Deferred.make<void>();
      let calls = 0;
      const work = Effect.suspend(() => {
        calls++;
        return (
          calls === 1
            ? Deferred.succeed(started, undefined)
            : calls === 2
              ? Deferred.succeed(retried, undefined)
              : calls === 3
                ? Deferred.succeed(third, undefined)
                : Effect.void
        ).pipe(Effect.andThen(Effect.fail(busy())));
      });
      const fiber = yield* recoverAcceptedTerminal(
        work,
        { runId, attemptId },
        Cause.fail(busy()),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(retried);
      assert.equal(calls, 2);
      yield* TestClock.adjust("2 seconds");
      yield* Deferred.await(third);
      assert.equal(calls, 3);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      assert.isTrue(Exit.isFailure(exit));
    }),
);

it.effect(
  "provider-owner terminal publication reconciles the exact batch after a lost commit reply",
  () => {
    let writes = 0;
    let retained: ReadonlyArray<
      import("@t3tools/contracts/orchestrationV2").OrchestrationV2StoredEvent
    > = [];
    const sink = Layer.mock(EventSink.EventSinkV2)({
      supersededTerminalTrace: SupersededTerminalTrace.make(),
      writeIfProviderThreadOwner: (input) =>
        Effect.gen(function* () {
          writes++;
          retained = input.events.map((event, index) => ({
            event,
            sequence: index + 1,
            commandId: input.commandId!,
          }));
          return yield* busy();
        }),
      readByCommandId: ({ commandId }) =>
        Stream.fromArray(retained.filter((row) => row.commandId === commandId)),
    });
    return Effect.gen(function* () {
      const publish = yield* makeTerminalPublisher;
      const original = event("event:owner-original", { ...run, status: "waiting" });
      const request = {
        type: "provider-owner" as const,
        input: {
          providerThreadId,
          runId,
          activeAttemptId: attemptId,
          expectedLastRunOrdinal: 1,
          events: [original],
        },
      };
      const first = yield* publish(terminal, "owner-ingestion", request).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(first));
      const result = yield* publish(terminal, "owner-ingestion", {
        ...request,
        input: {
          ...request.input,
          events: [event("event:replacement", { ...run, status: "failed" })],
        },
      });
      assert.isTrue(result.committed);
      assert.equal(result.storedEvents[0]?.event.id, original.id);
      assert.equal(writes, 1);
    }).pipe(Effect.provide(sink));
  },
);

it.effect(
  "a refused handoff and native finalization retain independent publication identities",
  () => {
    const calls: Array<CommandId> = [];
    const sink = Layer.mock(EventSink.EventSinkV2)({
      supersededTerminalTrace: SupersededTerminalTrace.make(),
      writeIfRunCurrent: (input) =>
        Effect.sync(() => {
          calls.push(input.commandId!);
          return { committed: calls.length > 1, storedEvents: [] };
        }),
    });
    return Effect.gen(function* () {
      const publish = yield* makeTerminalPublisher;
      const request = {
        type: "current" as const,
        input: {
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "running" as const,
          events: [event("event:handoff", { ...run, status: "waiting" })],
        },
      };
      assert.isFalse((yield* publish(terminal, "handoff-finalization", request)).committed);
      const native = {
        ...request,
        input: {
          ...request.input,
          events: [event("event:native-final", { ...run, status: "interrupted" })],
        },
      };
      assert.isTrue((yield* publish(terminal, "finalization", native)).committed);
      assert.isTrue((yield* publish(terminal, "finalization", native)).committed);
      assert.equal(calls.length, 2);
      assert.notEqual(calls[0], calls[1]);
    }).pipe(Effect.provide(sink));
  },
);

describe("accepted terminal recovery properties", () => {
  // Fixed seed: every run explores the same inputs, so a failure always replays.
  const SEED = 20_261_213;
  // `size` lets generated sequences reach their full length instead of the small default.
  const check = (runs: number, size?: number) => ({
    arbitrary: { seed: SEED, runs, ...(size === undefined ? {} : { size }) },
    timeout: 60_000,
  });

  const int = (minimum: number, maximum: number) =>
    Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
  const pick = <const A>(values: ReadonlyArray<A>) =>
    Arbitrary.map(int(0, values.length - 1), (index) => values[index]!);

  type Terminal = Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: "turn.terminal" }>;
  type Publish = Effect.Success<typeof makeTerminalPublisher>;
  type Publication = Parameters<Publish>[2];
  type Result = Effect.Success<ReturnType<Publish>>;

  const driver = ProviderDriverKind.make("codex");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const threadId = ThreadId.make("thread:terminal-model");
  const now = DateTime.makeUnsafe("2026-12-11T09:00:00Z");
  const RUNS = [0, 1] as const;
  const runIdOf = (run: number) => RunId.make(`run:terminal-model-${run}`);
  const attemptOf = (run: number) => RunAttemptId.make(`attempt:terminal-model-${run}`);
  const providerThreadOf = (run: number) =>
    ProviderThreadId.make(`provider-thread:terminal-${run}`);
  const nodeOf = (run: number) => NodeId.make(`node:terminal-model-${run}`);

  const terminalFor = (run: number): Terminal => {
    const providerTurnId = ProviderTurnId.make(`provider-turn:terminal-${run}`);
    return {
      type: "turn.terminal",
      driver,
      providerThreadId: providerThreadOf(run),
      providerTurnId,
      runOrdinal: run + 1,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
      providerTurn: {
        id: providerTurnId,
        providerThreadId: providerThreadOf(run),
        nodeId: nodeOf(run),
        runAttemptId: attemptOf(run),
        nativeTurnRef: { driver, nativeId: `native-turn-${run}`, strength: "strong" },
        ordinal: 1,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    };
  };

  const runRecord = (run: number, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
    id: runIdOf(run),
    threadId,
    ordinal: run + 1,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "synthetic" },
    providerThreadId: providerThreadOf(run),
    userMessageId: MessageId.make(`message:terminal-model-${run}`),
    rootNodeId: nodeOf(run),
    activeAttemptId: attemptOf(run),
    status,
    requestedAt: now,
    startedAt: now,
    completedAt: status === "running" || status === "waiting" ? null : now,
    checkpointId: null,
    contextHandoffId: null,
  });

  const runUpdated = (
    id: string,
    run: number,
    status: OrchestrationV2Run["status"],
  ): OrchestrationV2DomainEvent => ({
    id: EventId.make(id),
    type: "run.updated",
    threadId,
    runId: runIdOf(run),
    occurredAt: now,
    payload: runRecord(run, status),
  });

  const STAGES = ["finalization", "cleanup", "notice", "empty"] as const;
  type Stage = (typeof STAGES)[number];

  /**
   * The accepted publication for each stage, and a late replacement offered on a retry. A late
   * replacement would move the run back to running: writing it would resurrect a terminal run.
   */
  const publicationFor = (run: number, stage: Stage, late: boolean): Publication => {
    const lateEvents = [runUpdated(`event:t${run}:${stage}:late`, run, "running")];
    switch (stage) {
      case "finalization":
        return {
          type: "current",
          input: {
            threadId,
            runId: runIdOf(run),
            activeAttemptId: attemptOf(run),
            expectedStatus: "running",
            events: late
              ? lateEvents
              : [
                  runUpdated(`event:t${run}:finalization:0`, run, "waiting"),
                  runUpdated(`event:t${run}:finalization:1`, run, "completed"),
                ],
          },
        };
      case "cleanup":
        return {
          type: "provider-owner",
          input: {
            providerThreadId: providerThreadOf(run),
            runId: runIdOf(run),
            activeAttemptId: attemptOf(run),
            expectedLastRunOrdinal: run + 1,
            events: late ? lateEvents : [runUpdated(`event:t${run}:cleanup`, run, "completed")],
          },
        };
      case "notice":
        return {
          type: "unconditional",
          input: {
            events: late ? lateEvents : [runUpdated(`event:t${run}:notice`, run, "completed")],
            effects: [],
          },
        };
      case "empty":
        return { type: "unconditional", input: { events: [], effects: [] } };
    }
  };

  const WRITE_FAULTS = [
    "ok",
    "ok",
    "ok",
    "ok",
    "lost",
    "lost",
    "busy",
    "busy",
    "constraint",
  ] as const;
  const READ_FAULTS = [
    "ok",
    "ok",
    "ok",
    "ok",
    "ok",
    "busy",
    "busy",
    "tampered",
    "partial",
  ] as const;
  type WriteFault = (typeof WRITE_FAULTS)[number];
  type ReadFault = (typeof READ_FAULTS)[number];
  const TERMINAL_STATUS = new Set<OrchestrationV2Run["status"]>([
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]);

  const lockTimeout = () =>
    new EventSink.EventSinkWriteError({
      eventCount: 1,
      cause: new SqlError.SqlError({ reason: new SqlError.LockTimeoutError({ cause: null }) }),
    });
  const constraintFailure = () =>
    new EventSink.EventSinkWriteError({ eventCount: 1, cause: { errcode: 19 } });
  const readUnavailable = () =>
    new EventSink.EventSinkStreamError({
      threadId,
      cause: new SqliteReaderAdmissionError({ reason: "queue-timeout" }),
    });

  type WriteOutcome =
    | { readonly _tag: "failed"; readonly error: EventSink.EventSinkV2Error }
    | { readonly _tag: "returned"; readonly result: Result };

  /** An in-memory event log with the writer's atomic guards and one-shot injected faults. */
  class FaultySink {
    sequence = 0;
    readonly log: Array<OrchestrationV2StoredEvent> = [];
    readonly status = new Map<RunId, OrchestrationV2Run["status"]>();
    readonly attempts = new Map<RunId, RunAttemptId>();
    readonly owners = new Map<
      ProviderThreadId,
      { runId: RunId; attemptId: RunAttemptId; ordinal: number }
    >();
    readonly resurrections: Array<string> = [];
    plan: { write: WriteFault; read: ReadFault } = { write: "ok", read: "ok" };
    writes = 0;
    readbacks = 0;
    lastWrite: WriteOutcome | undefined;

    constructor() {
      for (const run of RUNS) {
        this.status.set(runIdOf(run), "running");
        this.attempts.set(runIdOf(run), attemptOf(run));
        this.owners.set(providerThreadOf(run), {
          runId: runIdOf(run),
          attemptId: attemptOf(run),
          ordinal: run + 1,
        });
      }
    }

    rows(commandId: CommandId) {
      return this.log.filter((row) => row.commandId === commandId);
    }

    setStatus(runId: RunId, next: OrchestrationV2Run["status"]) {
      const previous = this.status.get(runId);
      if (previous !== undefined && TERMINAL_STATUS.has(previous) && !TERMINAL_STATUS.has(next))
        this.resurrections.push(`${runId}: ${previous} -> ${next}`);
      this.status.set(runId, next);
    }

    /** A successor attempt takes the provider thread; Stop interrupts the old run if it is live. */
    supersede(run: number) {
      this.owners.set(providerThreadOf(run), {
        runId: RunId.make(`run:successor-${run}`),
        attemptId: RunAttemptId.make(`attempt:successor-${run}`),
        ordinal: run + 2,
      });
      if (!TERMINAL_STATUS.has(this.status.get(runIdOf(run))!))
        this.setStatus(runIdOf(run), "interrupted");
    }

    write(
      input: {
        readonly commandId?: CommandId;
        readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      },
      guard: () => boolean,
    ): Effect.Effect<Result, EventSink.EventSinkV2Error> {
      return Effect.suspend(() => {
        this.writes++;
        const outcome = this.decide(input, guard);
        this.lastWrite = outcome;
        return outcome._tag === "failed"
          ? Effect.fail(outcome.error)
          : Effect.succeed(outcome.result);
      });
    }

    private decide(
      input: {
        readonly commandId?: CommandId;
        readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      },
      guard: () => boolean,
    ): WriteOutcome {
      const fault = this.plan.write;
      if (fault === "busy") return { _tag: "failed", error: lockTimeout() };
      if (fault === "constraint") return { _tag: "failed", error: constraintFailure() };
      let result: Result = { committed: false, storedEvents: [] };
      if (guard()) {
        // Event IDs are unique in the log: a second commit of the same batch is refused.
        const ids = new Set(this.log.map((row) => row.event.id));
        if (input.events.some((event) => ids.has(event.id)))
          return { _tag: "failed", error: constraintFailure() };
        const stored = input.events.map((event) => ({
          sequence: ++this.sequence,
          commandId: input.commandId ?? null,
          event,
        }));
        this.log.push(...stored);
        for (const event of input.events)
          if (event.type === "run.updated") this.setStatus(event.runId!, event.payload.status);
        result = { committed: true, storedEvents: stored };
      }
      // The transaction's outcome is decided; only its response is lost.
      return fault === "lost"
        ? { _tag: "failed", error: lockTimeout() }
        : { _tag: "returned", result };
    }

    layer() {
      return Layer.mock(EventSink.EventSinkV2)({
        supersededTerminalTrace: SupersededTerminalTrace.make(),
        readByCommandId: ({ commandId }) =>
          Stream.unwrap(
            Effect.sync(() => {
              this.readbacks++;
              if (this.plan.read === "busy") return Stream.fail(readUnavailable());
              const rows = this.rows(commandId);
              // A partial read of a multi-event batch is missing its last event.
              if (this.plan.read === "partial" && rows.length > 1)
                return Stream.fromIterable(rows.slice(0, -1));
              // A tampered row keeps its ID and command but not its accepted content.
              return Stream.fromIterable(
                this.plan.read === "tampered"
                  ? rows.map((row, index) =>
                      index === 0 && row.event.type === "run.updated"
                        ? {
                            ...row,
                            event: {
                              ...row.event,
                              payload: { ...row.event.payload, status: "failed" as const },
                            },
                          }
                        : row,
                    )
                  : rows,
              );
            }),
          ),
        writeIfRunCurrent: (input) =>
          this.write(
            input,
            () =>
              this.status.get(input.runId) === input.expectedStatus &&
              this.attempts.get(input.runId) === input.activeAttemptId,
          ),
        writeIfProviderThreadOwner: (input) =>
          this.write(input, () => {
            const owner = this.owners.get(input.providerThreadId);
            return (
              owner?.runId === input.runId &&
              owner.attemptId === input.activeAttemptId &&
              owner.ordinal === input.expectedLastRunOrdinal
            );
          }),
        writeWithEffects: (input) =>
          this.write(input, () => true).pipe(Effect.map((result) => result.storedEvents)),
      });
    }
  }

  type PublisherCommand =
    | {
        readonly _tag: "publish";
        readonly object: number;
        readonly stage: Stage;
        readonly late: boolean;
        readonly write: WriteFault;
        readonly read: ReadFault;
      }
    | { readonly _tag: "redeliver"; readonly run: number }
    | { readonly _tag: "restart" }
    | { readonly _tag: "supersede"; readonly run: number };

  const publisherCommand: Arbitrary.Arbitrary<PublisherCommand> = Arbitrary.map(
    Arbitrary.all([
      int(0, 99),
      int(0, 15),
      pick([...STAGES.slice(0, 3), ...STAGES.slice(0, 3), "empty"] as const),
      pick([false, false, true] as const),
      pick(WRITE_FAULTS),
      pick(READ_FAULTS),
    ]),
    ([kind, index, stage, late, write, read]): PublisherCommand =>
      kind < 80
        ? { _tag: "publish", object: index, stage, late, write, read }
        : kind < 87
          ? { _tag: "redeliver", run: index % RUNS.length }
          : kind < 93
            ? { _tag: "restart" }
            : { _tag: "supersede", run: index % RUNS.length },
  );

  const valueOf = <A>(exit: Exit.Exit<A, unknown>, label: () => string): A => {
    if (Exit.isFailure(exit))
      return assert.fail(`${label()} failed: ${String(Cause.squash(exit.cause))}`);
    return exit.value;
  };

  interface Entry {
    readonly commandId: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    uncertain: boolean;
    result?: Result;
  }

  interface PublisherCoverage {
    readonly counts: Map<string, number>;
  }
  const tally = (coverage: PublisherCoverage, key: string) =>
    coverage.counts.set(key, (coverage.counts.get(key) ?? 0) + 1);

  const runPublisherModel = Effect.fnUntraced(function* (
    commands: ReadonlyArray<PublisherCommand>,
    coverage: PublisherCoverage = { counts: new Map() },
  ) {
    const sink = new FaultySink();
    const makePublisher = makeTerminalPublisher.pipe(Effect.provide(sink.layer()));
    const publishers: Array<Publish> = [yield* makePublisher];
    const objects: Array<{ readonly run: number; readonly terminal: Terminal }> = RUNS.map(
      (run) => ({
        run,
        terminal: terminalFor(run),
      }),
    );
    const entries = new Map<string, Entry>();

    /** Publishes once and checks the outcome against the model, including every sink call. */
    const publishOnce = Effect.fnUntraced(function* (
      instance: number,
      objectIndex: number,
      stage: Stage,
      late: boolean,
    ) {
      const { run, terminal } = objects[objectIndex]!;
      const key = `${instance}|${objectIndex}|${stage}`;
      const known = entries.get(key);
      // Only a retry can carry a late replacement; the first publication is the accepted one.
      const publication = publicationFor(run, stage, late && known !== undefined);
      const writes = sink.writes;
      const readbacks = sink.readbacks;
      // What a readback in this call can see: the log before this call writes anything.
      const rows = known === undefined ? [] : sink.rows(known.commandId).map((row) => ({ ...row }));
      sink.lastWrite = undefined;
      const exit = yield* Effect.exit(publishers[instance]!(terminal, stage, publication));
      const label = () => `${key} (${sink.plan.write}/${sink.plan.read})`;

      if (publication.input.events.length === 0) {
        assert.deepStrictEqual(
          valueOf(exit, label),
          { committed: true, storedEvents: [] },
          label(),
        );
        assert.strictEqual(sink.writes + sink.readbacks, writes + readbacks, label());
        tally(coverage, "empty");
        return;
      }
      let entry = known;
      if (entry === undefined) {
        entry = {
          commandId: CommandId.make(`command:accepted-terminal:${publication.input.events[0]!.id}`),
          events: publication.input.events,
          uncertain: false,
        };
        entries.set(key, entry);
      }
      if (entry.result !== undefined) {
        // A returned result is final: replays read nothing and write nothing.
        assert.strictEqual(valueOf(exit, label), entry.result, label());
        assert.strictEqual(sink.writes, writes, label());
        assert.strictEqual(sink.readbacks, readbacks, label());
        tally(coverage, "replayed");
        return;
      }
      if (entry.uncertain) {
        assert.strictEqual(sink.readbacks, readbacks + 1, `${label()} did not read back`);
        const unverifiable =
          (rows.length > 0 && sink.plan.read === "tampered") ||
          (rows.length > 1 && sink.plan.read === "partial");
        if (sink.plan.read === "busy" || unverifiable) {
          // An unreadable or unverifiable original stays uncertain: never rewritten, never accepted.
          assert.isTrue(Exit.isFailure(exit), `${label()} accepted an unverified readback`);
          assert.strictEqual(sink.writes, writes, `${label()} wrote while uncertain`);
          tally(
            coverage,
            sink.plan.read === "busy" ? "readback-unavailable" : `readback-${sink.plan.read}`,
          );
          return;
        }
        if (rows.length > 0) {
          const recovered = valueOf(exit, label);
          assert.deepStrictEqual(recovered, { committed: true, storedEvents: rows }, label());
          assert.strictEqual(sink.writes, writes, `${label()} rewrote a committed batch`);
          entry.result = recovered;
          tally(coverage, "readback-recovered");
          return;
        }
        entry.uncertain = false;
        tally(coverage, "readback-absent");
      } else {
        assert.strictEqual(sink.readbacks, readbacks, `${label()} read back without uncertainty`);
      }
      assert.strictEqual(sink.writes, writes + 1, `${label()} did not write exactly once`);
      const outcome = sink.lastWrite!;
      entry.uncertain = true;
      if (outcome._tag === "failed") {
        assert.isTrue(Exit.isFailure(exit), label());
        if (Exit.isFailure(exit))
          assert.strictEqual(Cause.squash(exit.cause), outcome.error, label());
        tally(coverage, "write-failed");
        return;
      }
      const returned = valueOf(exit, label);
      assert.deepStrictEqual(returned, outcome.result, label());
      entry.uncertain = false;
      // Replays must hand back this same retained object.
      entry.result = returned;
      tally(coverage, outcome.result.committed ? "write-committed" : "write-refused");
    });

    const invariants = () => {
      assert.deepStrictEqual(sink.resurrections, [], "a terminal run was resurrected");
      for (const row of sink.log)
        assert.isFalse(
          row.event.id.endsWith(":late"),
          `late replacement ${row.event.id} was written`,
        );
      for (const [key, entry] of entries) {
        const rows = sink.rows(entry.commandId);
        // One accepted batch per command, exactly as first published.
        if (rows.length > 0)
          assert.deepStrictEqual(
            rows.map((row) => row.event),
            entry.events,
            `${key} committed other content`,
          );
        if (entry.result?.committed === true)
          assert.deepStrictEqual(
            entry.result.storedEvents,
            rows,
            `${key} lost its accepted result`,
          );
      }
    };

    for (const step of commands) {
      switch (step._tag) {
        case "publish": {
          sink.plan = { write: step.write, read: step.read };
          yield* publishOnce(
            publishers.length - 1,
            step.object % objects.length,
            step.stage,
            step.late,
          );
          break;
        }
        case "redeliver": {
          // The same terminal delivered again as a new object.
          objects.push({ run: step.run, terminal: { ...terminalFor(step.run) } });
          tally(coverage, "redelivered");
          break;
        }
        case "restart": {
          publishers.push(yield* makePublisher);
          tally(coverage, "restarted");
          break;
        }
        case "supersede": {
          sink.supersede(step.run);
          tally(coverage, "superseded");
          break;
        }
      }
      invariants();
    }

    // Liveness: once faults stop, one recovery sweep by every publisher settles every key,
    // even when each retry offers a late replacement.
    sink.plan = { write: "ok", read: "ok" };
    for (const key of Array.from(entries.keys())) {
      const [instance, objectIndex, stage] = key.split("|");
      yield* publishOnce(Number(instance), Number(objectIndex), stage as Stage, true);
      assert.isDefined(entries.get(key)!.result, `${key} was not settled by the recovery sweep`);
    }
    invariants();
    const before = { writes: sink.writes, readbacks: sink.readbacks };
    for (const key of entries.keys()) {
      const [instance, objectIndex, stage] = key.split("|");
      yield* publishOnce(Number(instance), Number(objectIndex), stage as Stage, true);
    }
    assert.deepStrictEqual({ writes: sink.writes, readbacks: sink.readbacks }, before);
    tally(coverage, "swept");
    return coverage;
  });

  const publisherCommands = Arbitrary.array(publisherCommand, { minLength: 10, maxLength: 80 });

  const FAILURES = [
    "admission",
    "lock-timeout",
    "busy",
    "locked",
    "busy-extended",
    "locked-extended",
    "constraint",
    "message",
    "opaque",
  ] as const;
  type Failure = (typeof FAILURES)[number];
  const TRANSIENT = new Set<Failure>([
    "admission",
    "lock-timeout",
    "busy",
    "locked",
    "busy-extended",
    "locked-extended",
  ]);
  const causeOf = (failure: Failure): Cause.Cause<object> => {
    switch (failure) {
      case "admission":
        return Cause.fail({ cause: new SqliteReaderAdmissionError({ reason: "queue-timeout" }) });
      case "lock-timeout":
        return Cause.fail(lockTimeout());
      case "busy":
        return Cause.die({ cause: { errcode: 5 } });
      case "locked":
        return Cause.fail({ cause: { errcode: 6 } });
      case "busy-extended":
        return Cause.die({ cause: { errcode: 261 } });
      case "locked-extended":
        return Cause.fail({ cause: { reason: { errcode: 262 } } });
      case "constraint":
        return Cause.fail({ cause: { errcode: 19 } });
      case "message":
        // Message text is never retry authority.
        return Cause.fail(new Error("SQLITE_BUSY: database is locked (queue-timeout)"));
      case "opaque":
        return Cause.die("transient-looking but opaque");
    }
  };
  // Mostly transient so sequences run long enough to cross the ten-minute warning interval.
  const failure = pick([
    ...Array.from({ length: 12 }, (_, index) => FAILURES[index % 6]!),
    ...FAILURES,
  ]);

  const delaySeconds = (retry: number) => Math.min(2 ** retry, 30);

  describe("accepted terminal publication (properties)", () => {
    it.effect.prop(
      "duplicate, redelivered, reordered and restarted publication never loses, doubles or resurrects a terminal",
      [publisherCommands],
      ([sequence]) => runPublisherModel(sequence),
      check(200, 100),
    );

    it.effect("the sampled publication sequences reach every fault and recovery path", () =>
      Effect.gen(function* () {
        const coverage: PublisherCoverage = { counts: new Map() };
        for (const sequence of yield* Arbitrary.sampleEffect(publisherCommands, {
          seed: SEED,
          count: 120,
          size: 100,
        }))
          yield* runPublisherModel(sequence, coverage);
        for (const key of [
          "empty",
          "replayed",
          "readback-unavailable",
          "readback-tampered",
          "readback-partial",
          "readback-recovered",
          "readback-absent",
          "write-failed",
          "write-committed",
          "write-refused",
          "redelivered",
          "restarted",
          "superseded",
        ])
          assert.isAbove(coverage.counts.get(key) ?? 0, 0, `${key} was never exercised`);
        assert.strictEqual(coverage.counts.get("swept"), 120);
      }),
    );
  });

  describe("accepted terminal recovery (properties)", () => {
    it.effect.prop(
      "retries only transient storage failures, on a capped backoff, and keeps the final cause",
      [failure, Arbitrary.array(failure, { maxLength: 40 })],
      ([initial, outcomes]) =>
        Effect.gen(function* () {
          let calls = 0;
          let warnings = 0;
          const causes = outcomes.map(causeOf);
          const initialCause = causeOf(initial);
          const work = Effect.suspend(() => {
            const cause = causes[calls++];
            return cause === undefined ? Effect.succeed(calls) : Effect.failCause(cause);
          });
          const fiber = yield* recoverAcceptedTerminal(
            work,
            { runId: runIdOf(0), attemptId: attemptOf(0) },
            initialCause,
          ).pipe(
            Effect.exit,
            Effect.provide(
              Logger.layer([
                Logger.make((options) => {
                  if (options.logLevel === "Warn") warnings++;
                }),
              ]),
            ),
            Effect.forkChild({ startImmediately: true }),
          );
          const finished = () => {
            const outer = fiber.pollUnsafe();
            return outer !== undefined && Exit.isSuccess(outer) ? outer.value : undefined;
          };
          const expectFailure = (cause: Cause.Cause<object>) => {
            const exit = finished();
            assert.isTrue(exit !== undefined && Exit.isFailure(exit), "recovery did not fail");
            if (exit === undefined || Exit.isSuccess(exit)) return;
            assert.strictEqual(Cause.squash(exit.cause), Cause.squash(cause));
            assert.strictEqual(Cause.hasDies(exit.cause), Cause.hasDies(cause));
          };
          if (!TRANSIENT.has(initial)) {
            // A non-transient original failure is reported unchanged and never re-run.
            expectFailure(initialCause);
            assert.strictEqual(calls, 0);
            return;
          }
          // Each retry waits exactly its capped exponential delay, never less.
          let elapsed = 0;
          let nextWarningAt = 0;
          let expectedWarnings = 0;
          let attempt = 0;
          for (; attempt < outcomes.length; attempt++) {
            assert.strictEqual(calls, attempt + 1, `attempt ${attempt} did not run at ${elapsed}s`);
            const outcome = outcomes[attempt]!;
            if (!TRANSIENT.has(outcome)) break;
            if (elapsed >= nextWarningAt) {
              expectedWarnings++;
              nextWarningAt = elapsed + 600;
            }
            const delay = delaySeconds(attempt);
            yield* TestClock.adjust((delay - 1) * 1_000);
            assert.strictEqual(
              calls,
              attempt + 1,
              `retry ${attempt} ran before its ${delay}s delay`,
            );
            yield* TestClock.adjust(1_000);
            elapsed += delay;
          }
          if (attempt < outcomes.length) {
            // The first non-transient failure ends recovery with its own cause.
            expectFailure(causes[attempt]!);
          } else {
            const exit = finished();
            assert.isTrue(exit !== undefined && Exit.isSuccess(exit), "recovery did not succeed");
            if (exit !== undefined && Exit.isSuccess(exit))
              assert.strictEqual(exit.value, outcomes.length + 1);
          }
          assert.strictEqual(
            warnings,
            expectedWarnings,
            "warnings are rate-limited to one per ten minutes",
          );
        }),
      check(150),
    );

    it.effect.prop(
      "a terminal keeps its first successful normalization through failures and later attempts",
      [
        Arbitrary.array(Arbitrary.all([int(0, 2), pick(["fail", "succeed"] as const)]), {
          maxLength: 30,
        }),
      ],
      ([attempts]) =>
        Effect.gen(function* () {
          const normalize = makeTerminalNormalizer();
          const terminals = RUNS.map(terminalFor).concat([terminalFor(0)]);
          const retained = new Map<Terminal, ReadonlyArray<OrchestrationV2DomainEvent>>();
          for (const [index, [which, outcome]] of attempts.entries()) {
            const terminal = terminals[which]!;
            let ran = false;
            const events = [
              runUpdated(`event:normalized-${index}`, which % RUNS.length, "completed"),
            ];
            const exit = yield* Effect.exit(
              normalize(
                terminal,
                Effect.suspend(() => {
                  ran = true;
                  return outcome === "fail"
                    ? Effect.fail("unavailable" as const)
                    : Effect.succeed(events);
                }),
              ),
            );
            const kept = retained.get(terminal);
            if (kept !== undefined) {
              // Retained output is reused without normalizing again.
              assert.isFalse(ran);
              assert.strictEqual(
                valueOf(exit, () => "retained normalization"),
                kept,
              );
            } else if (outcome === "fail") {
              assert.isTrue(ran);
              assert.isTrue(Exit.isFailure(exit) && Cause.squash(exit.cause) === "unavailable");
            } else {
              assert.isTrue(ran);
              assert.strictEqual(
                valueOf(exit, () => "first normalization"),
                events,
              );
              retained.set(terminal, events);
            }
          }
        }),
      check(200),
    );

    it.prop(
      "transient classification follows native codes through bounded wrappers, never message text",
      [
        Arbitrary.array(pick(["cause", "reason", "fail", "die", "decoy", "cycle"] as const), {
          maxLength: 20,
        }),
        pick([5, 6, 261, 262, 517, 518, 19, 13, 10, 1, 0, 1029] as const),
        pick(["code", "lock-timeout", "message", "throwing"] as const),
      ],
      ([wrappers, errcode, leafKind]) => {
        const leaf: unknown =
          leafKind === "code"
            ? { errcode }
            : leafKind === "lock-timeout"
              ? new SqlError.LockTimeoutError({ cause: null })
              : leafKind === "message"
                ? new Error(`SQLITE_BUSY errcode ${errcode}`)
                : Object.defineProperty({}, "errcode", {
                    get() {
                      throw new Error("opaque");
                    },
                  });
        // Wrap from the leaf outward, tracking how deep the leaf sits from the root.
        let value = leaf;
        let depth = 0;
        for (const wrapper of wrappers) {
          const inner = value;
          switch (wrapper) {
            case "cause":
              value = { cause: inner, message: "SQLITE_BUSY" };
              depth += 1;
              break;
            case "reason":
              value = { reason: inner };
              depth += 1;
              break;
            case "fail":
              value = Cause.fail(inner);
              depth += 2;
              break;
            case "die":
              value = Cause.die(inner);
              depth += 2;
              break;
            case "decoy":
              value = {
                cause: inner,
                reason: { message: "database is locked", code: "SQLITE_BUSY" },
              };
              depth += 1;
              break;
            case "cycle": {
              const node: Record<string, unknown> = { reason: inner };
              node.cause = node;
              value = node;
              depth += 1;
              break;
            }
          }
        }
        const transientLeaf =
          leafKind === "lock-timeout" || (leafKind === "code" && [5, 6].includes(errcode & 0xff));
        assert.strictEqual(isTransientLocalStorageFailure(value), transientLeaf && depth <= 16);
      },
      check(400, 30),
    );
  });
});
