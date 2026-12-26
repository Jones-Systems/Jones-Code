import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EventId,
  MessageId,
  NodeId,
  type ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

/**
 * Real SQLite stores and EventSink: the update paths must commit through EventSink's own batch.
 * The fleet rehearsal supplies an on-disk WAL database; unit tests use memory.
 */
export const continuationLayerWith = <E, R>(
  database: Layer.Layer<SqlClient.SqlClient, E, R>,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  EventSink.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
        EffectOutbox.layer,
        ServerSettings.layerTest(settings),
      ).pipe(Layer.provideMerge(database)),
    ),
  );

export const continuationLayer = (settings: Parameters<typeof ServerSettings.layerTest>[0] = {}) =>
  continuationLayerWith(Sqlite.layerMemory, settings);

/** Seeds a thread whose running turn is eligible for continuation after an update. */
export const seedRunningThread = Effect.fn(function* (name: string, projectId: ProjectId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:update-continuation:${name}`);
  const runId = RunId.make(`run:update-continuation:${name}`);
  const attemptId = RunAttemptId.make(`attempt:update-continuation:${name}`);
  const providerSessionId = ProviderSessionId.make(`session:update-continuation:${name}`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:update-continuation:${name}`);
  const rootNodeId = NodeId.make(`node:update-continuation:${name}`);
  const providerTurnId = ProviderTurnId.make(`provider-turn:update-continuation:${name}`);
  yield* projections.apply({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: name,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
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
    },
  });
  yield* projections.apply({
    id: EventId.make(`event:${threadId}:session`),
    type: "provider-session.attached",
    threadId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: {
      id: providerSessionId,
      driver,
      providerInstanceId,
      status: "ready",
      cwd: "/workspace",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`event:${threadId}:provider-thread`),
    type: "provider-thread.updated",
    threadId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: {
      id: providerThreadId,
      appThreadId: threadId,
      ownerNodeId: null,
      driver,
      providerInstanceId,
      providerSessionId,
      nativeThreadRef: { driver, nativeId: `native:${name}`, strength: "strong" },
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      pendingBackgroundTasks: [],
    },
  });
  yield* projections.apply({
    id: EventId.make(`event:${runId}:created`),
    type: "run.created",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId,
      activeAttemptId: attemptId,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`event:${attemptId}:created`),
    type: "run-attempt.created",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId,
      providerThreadId,
      providerTurnId,
      reason: "initial",
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`event:${threadId}:turn`),
    type: "provider-turn.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: {
      id: providerTurnId,
      providerThreadId,
      nodeId: rootNodeId,
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });
  return { threadId, runId };
});
