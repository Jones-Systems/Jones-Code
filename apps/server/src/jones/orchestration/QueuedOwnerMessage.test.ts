import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

const old = DateTime.makeUnsafe("2026-12-03T12:00:00Z");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

const queueMessage = Effect.fn(function* (
  name: string,
  message: Partial<OrchestrationV2ConversationMessage>,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:queued-owner:${name}`);
  yield* store.apply({
    id: EventId.make(`event:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: old,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:queued-owner"),
      title: name,
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: old,
      updatedAt: old,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  const messageId = MessageId.make(`message:${threadId}`);
  yield* store.apply({
    id: EventId.make(`event:${messageId}`),
    type: "message.updated",
    threadId,
    occurredAt: old,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: messageId,
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text: "Queued",
      attachments: [],
      streaming: false,
      createdAt: old,
      updatedAt: old,
      ...message,
    },
  });
  const run = {
    id: RunId.make(`run:${threadId}`),
    threadId,
    ordinal: 1,
    providerInstanceId: instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: messageId,
    rootNodeId: null,
    activeAttemptId: null,
    status: "queued" as const,
    requestedAt: old,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  yield* store.apply({
    id: EventId.make(`event:${run.id}`),
    type: "run.created",
    threadId,
    occurredAt: old,
    payload: run,
  });
  return { threadId, run };
});

it.effect.each([
  {
    store: "sql",
    layer: ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    ),
  },
  { store: "memory", layer: ProjectionStore.layerMemory },
])("$store: a queued owner message is not offered for settlement until it leaves", ({ layer }) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const owner = yield* queueMessage("owner", {});
    // Settling cancels these queued runs, so they stay candidates.
    const automatic = [
      yield* queueMessage("agent", { createdBy: "agent", creationSource: "mcp" }),
      yield* queueMessage("scheduled", { scheduledTaskId: ScheduledTaskId.make("task:check") }),
      yield* queueMessage("notification", {
        notification: {
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Checks finished",
        },
      }),
    ].map(({ threadId }) => threadId);
    const ids = (threadId?: ThreadId) =>
      store
        .getSettlementCandidates(threadId)
        .pipe(Effect.map((threads) => new Set(threads.map((thread) => thread.id))));

    assert.deepEqual(yield* ids(), new Set(automatic));
    assert.deepEqual(yield* ids(owner.threadId), new Set());

    yield* store.apply({
      id: EventId.make("event:queued-owner:removed"),
      type: "run.updated",
      threadId: owner.threadId,
      occurredAt: old,
      payload: { ...owner.run, status: "cancelled", completedAt: old },
    });
    assert.deepEqual(yield* ids(owner.threadId), new Set([owner.threadId]));
  }).pipe(Effect.provide(layer)),
);
