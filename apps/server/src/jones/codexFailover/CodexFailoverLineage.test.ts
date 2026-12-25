import { assert, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  makeProviderThread,
  makeThread,
  providerThreadUpdatedEvent,
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER as driver,
  TEST_PROVIDER_INSTANCE_ID as providerInstanceId,
  threadCreatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import { countSqlReads } from "../testing/SqlReads.testkit.ts";
import * as Lineage from "./CodexFailoverLineage.ts";

const testLayer = Projections.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

// Every finished step of every thread asks for its owners, so the parent's task list must not matter.
it.effect("a finished step reads the same few rows however many tasks its parent has", () =>
  Effect.gen(function* () {
    const store = yield* Projections.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const native = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });
    const parent = makeThread(ThreadId.make("thread:parent"), now);
    const parentProvider = makeProviderThread(
      parent.id,
      ProviderThreadId.make("provider:parent"),
      now,
      {
        nativeThreadRef: native("parent"),
      },
    );
    const childThreadId = ThreadId.make("thread:child");
    const nodeId = NodeId.make("node:child");
    const childProvider = makeProviderThread(
      childThreadId,
      ProviderThreadId.make("provider:child"),
      now,
      {
        nativeThreadRef: native("child"),
        forkedFrom: {
          providerThreadId: parentProvider.id,
          providerTurnId: ProviderTurnId.make("turn:parent"),
        },
      },
    );
    // The same child-thread materializer as CodexAdapter.
    const child = makeSubagentChildThread({
      parentThread: parent,
      childThreadId,
      parentNodeId: nodeId,
      activeProviderThreadId: childProvider.id,
      providerInstanceId,
      modelSelection: TEST_MODEL_SELECTION,
      title: "child",
      now,
      createdBy: "agent",
      creationSource: "provider",
    });
    const task: OrchestrationV2Subagent = {
      id: nodeId,
      threadId: parent.id,
      runId: null,
      parentNodeId: NodeId.make("node:parent"),
      origin: "provider_native",
      createdBy: "agent",
      driver,
      providerInstanceId,
      providerThreadId: childProvider.id,
      childThreadId,
      nativeTaskRef: native("spawn:child"),
      prompt: "child",
      title: "child",
      model: TEST_MODEL_SELECTION.model,
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    const addTask = (payload: OrchestrationV2Subagent) =>
      store.apply({
        id: EventId.make(`event:${payload.id}`),
        type: "subagent.updated",
        threadId: parent.id,
        occurredAt: now,
        payload,
      });
    yield* store.apply(threadCreatedEvent("event:parent", parent));
    yield* store.apply(providerThreadUpdatedEvent("event:parent-provider", parentProvider));
    yield* store.apply(threadCreatedEvent("event:child", child));
    yield* store.apply(providerThreadUpdatedEvent("event:child-provider", childProvider));
    yield* addTask(task);

    const lineage = yield* Lineage.make();
    const reads = Effect.fnUntraced(function* () {
      assert.deepEqual(yield* lineage.settleThreadIds(child.id), [child.id, parent.id]);
      return {
        parent: yield* countSqlReads(lineage.settleThreadIds(parent.id)),
        child: yield* countSqlReads(lineage.settleThreadIds(child.id)),
      };
    });
    const few = yield* reads();
    for (let index = 0; index < 40; index++)
      yield* addTask({
        ...task,
        id: NodeId.make(`node:sibling:${index}`),
        childThreadId: null,
        providerThreadId: null,
      });
    const many = yield* reads();
    assert.deepEqual(many, few);
    assert.deepEqual(many.parent, { statements: 1, rows: 1 });
  }).pipe(Effect.provide(testLayer)),
);
