import * as NodeWorkerThreads from "node:worker_threads";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2DomainEventJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const layer = (() => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
})();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor progress writes", () => {
  it.effect(
    "stores tool nodes, command items and messages exactly as the JSON event codec encodes them",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const driver = ProviderDriverKind.make("acp");
        const startedAt = DateTime.makeUnsafe("2026-03-01T10:00:00.123Z");
        const nativeItemRef = { driver, nativeId: "  call-1  ", strength: "strong" as const };
        const node: OrchestrationV2ExecutionNode = {
          id: NodeId.make("node:ingest-tool"),
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: NodeId.make("node:ingest-root"),
          kind: "tool_call",
          status: "running",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem = {
          type: "command_execution",
          id: TurnItemId.make("item:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          parentItemId: null,
          ordinal: 4,
          status: "completed",
          title: null,
          toolSource: { key: " shell ", name: "Shell", kind: "integration" },
          input: "ls",
          output: "a\nb",
          exitCode: 0,
          startedAt,
          completedAt: DateTime.makeUnsafe("2026-03-01T10:00:01Z"),
          updatedAt: startedAt,
        };
        const message: OrchestrationV2ConversationMessage = {
          createdBy: "agent",
          creationSource: "provider",
          id: MessageId.make("message:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          role: "assistant",
          text: "  partial  ",
          attachments: [],
          streaming: true,
          createdAt: startedAt,
          updatedAt: startedAt,
        };
        // Its notification source encodes to a legacy shape, so it cannot be stringified as decoded.
        const notice: OrchestrationV2ConversationMessage = {
          ...message,
          id: MessageId.make("message:ingest-notice"),
          notification: { source: { kind: "subagent" }, outcome: "completed", summary: "Done" },
        };
        const extraNode = { ...node, extra: "dropped" };
        const ingest = (event: ProviderEventIngestor.ProviderEventIngestInput["event"]) =>
          ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-tool"),
            providerInstanceId: instanceId,
            threadId,
            event,
          });
        const stored = [
          ...(yield* ingest({ type: "node.updated", driver, node: extraNode })),
          ...(yield* ingest({ type: "turn_item.updated", driver, turnItem: item })),
          ...(yield* ingest({ type: "message.updated", driver, message })),
          ...(yield* ingest({ type: "message.updated", driver, message: notice })),
        ];
        assert.deepEqual(yield* ingest({ type: "node.updated", driver, node: extraNode }), []);
        assert.equal(stored.length, 4);
        const encode = Schema.encodeEffect(OrchestrationV2DomainEventJson);
        for (const { event, sequence } of stored) {
          const [row] = yield* sql<{
            readonly event_type: string;
            readonly occurred_at: string;
            readonly payload_json: string;
          }>`SELECT event_type, occurred_at, payload_json FROM orchestration_events WHERE sequence = ${sequence}`;
          const encoded = yield* encode(event);
          assert.deepEqual(row, {
            event_type: encoded.type,
            occurred_at: encoded.occurredAt,
            payload_json: JSON.stringify(encoded.payload),
          });
        }
        const replayed = yield* eventStore
          .read({ threadId, afterSequence: stored[0]!.sequence - 1 })
          .pipe(Stream.runCollect);
        assert.deepEqual(replayed, stored);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "routes streaming progress events through atomic batches while keeping cancellation guards",
    () =>
      Effect.gen(function* () {
        const atomicBatches: Array<Set<unknown>> = [];
        const originalPostMessage = NodeWorkerThreads.Worker.prototype.postMessage;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(NodeWorkerThreads.Worker.prototype, "postMessage")
              .mockImplementation(function (this: NodeWorkerThreads.Worker, ...args) {
                const [message] = args as [
                  {
                    readonly atomic?: boolean;
                    readonly batch?: ReadonlyArray<{ readonly params: unknown[] }>;
                  },
                ];
                if (message?.atomic === true && message.batch) {
                  atomicBatches.push(new Set(message.batch.flatMap((stmt) => stmt.params)));
                }
                return originalPostMessage.apply(this, args);
              }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ingest-progress-fast-" });
        const database = SqlitePersistence.layerFromPath(path.join(dir, "statev2.sqlite"));
        const stores = Layer.merge(
          EventStore.layer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
        ).pipe(Layer.provide(database));
        const git = GitVcsDriver.layer.pipe(
          Layer.provide(ServerConfig.layerTest(dir, { prefix: "ingest-fast-git-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const fileLayer = ProviderEventIngestor.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              database,
              stores,
              EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
              IdAllocator.layer,
              ThreadCommandExecutor.layer,
              ProviderInstanceRegistry.layerEmpty,
            ).pipe(Layer.provideMerge(git)),
          ),
        );

        yield* Effect.gen(function* () {
          yield* createThread;
          const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const driver = ProviderDriverKind.make("acp");
          const now = yield* DateTime.now;
          const nodeId = NodeId.make("node:ingest-fast");
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: NodeId.make("node:ingest-fast-root"),
            kind: "tool_call",
            status: "running",
            countsForRun: true,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          };
          const message: OrchestrationV2ConversationMessage = {
            createdBy: "agent",
            creationSource: "provider",
            id: MessageId.make("message:ingest-fast"),
            threadId,
            runId: null,
            nodeId,
            role: "assistant",
            text: "hello",
            attachments: [],
            streaming: true,
            createdAt: now,
            updatedAt: now,
          };
          const requestId = RuntimeRequestId.make("req:ingest-fast");
          const resolvedRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId: NodeId.make("node:req-fast"),
            providerTurnId: ProviderTurnId.make("turn:ingest-fast"),
            nativeRequestRef: null,
            kind: "command",
            status: "resolved",
            responseCapability: {
              type: "live",
              providerSessionId: ProviderSessionId.make("provider-session:ingest-fast"),
            },
            createdAt: now,
            resolvedAt: now,
          };
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("ev:resolved-req"),
                type: "runtime-request.updated",
                threadId,
                runId: originRunId,
                occurredAt: now,
                payload: resolvedRequest,
              },
            ],
          });

          atomicBatches.length = 0;
          const [storedNode] = yield* ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-fast"),
            providerInstanceId: instanceId,
            threadId,
            event: { type: "node.updated", driver, node },
          });
          const [storedMsg] = yield* ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-fast"),
            providerInstanceId: instanceId,
            threadId,
            event: { type: "message.updated", driver, message },
          });
          const [storedPlan] = yield* ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-fast"),
            providerInstanceId: instanceId,
            threadId,
            runId: originRunId,
            event: { type: "plan.updated", driver, plan },
          });
          const sawInAtomicBatch = (eventId: EventId) =>
            atomicBatches.some((params) => params.has(eventId));
          assert.isTrue(sawInAtomicBatch(storedNode!.event.id));
          assert.isTrue(sawInAtomicBatch(storedMsg!.event.id));
          assert.isTrue(sawInAtomicBatch(storedPlan!.event.id));

          const batchCountBeforeCancel = atomicBatches.length;
          const cancelled = yield* ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-fast"),
            providerInstanceId: instanceId,
            threadId,
            runId: originRunId,
            event: {
              type: "runtime_request.updated",
              driver,
              runtimeRequest: { ...resolvedRequest, status: "cancelled" },
            },
          });
          assert.deepEqual(cancelled, []);
          assert.equal(atomicBatches.length, batchCountBeforeCancel);
          const storedRequest = yield* projections.getRuntimeRequest(threadId, requestId);
          assert.equal(storedRequest?.status, "resolved");
        }).pipe(Effect.provide(fileLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
