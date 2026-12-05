import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  MessageId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  clearProviderSessionContinuationMarkers,
  markOptedInProviderSessionsForContinuation,
  markRunningProviderSessionsForContinuation,
} from "./ServerUpdateContinuation.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const optedInProject = ProjectId.make("project:update-continuation:opted-in");
const optedOutProject = ProjectId.make("project:update-continuation:opted-out");

// Real SQLite stores and EventSink: the update paths must commit through EventSink's own batch.
const layer = (settings: Parameters<typeof ServerSettings.layerTest>[0] = {}) =>
  EventSink.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
        EffectOutbox.layer,
        ServerSettings.layerTest(settings),
      ).pipe(Layer.provideMerge(Sqlite.layerMemory)),
    ),
  );
const settingsLayer = layer({
  projectSettingsOverrides: { [optedOutProject]: { continueThreadsAfterServerUpdate: false } },
});

/** Seeds a thread whose running turn is eligible for continuation after an update. */
const seedRunningThread = Effect.fn(function* (name: string, projectId: ProjectId) {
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
      capabilities: CodexProviderCapabilitiesV2,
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

interface MarkerRow {
  readonly effect_id: string;
  readonly thread_id: string;
  readonly status: string;
  readonly source_run_id: string;
  readonly prepared_for_restart: number;
  readonly continue_without_preference: number;
}

const markerRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<MarkerRow>`SELECT effect_id, thread_id, status,
      json_extract(payload_json, '$.sourceRunId') AS source_run_id,
      json_extract(payload_json, '$.preparedForRestart') AS prepared_for_restart,
      json_extract(payload_json, '$.continueWithoutPreference') AS continue_without_preference
    FROM orchestration_v2_effect_outbox
    WHERE command_id GLOB 'command:server-update-prepare:*'
      AND effect_type = 'provider-runtime.continue'
    ORDER BY thread_id`;
});

it.effect("marks only opted-in running threads through EventSink and clears their markers", () =>
  Effect.gen(function* () {
    const optedIn = yield* seedRunningThread("opted-in", optedInProject);
    yield* seedRunningThread("opted-out", optedOutProject);

    const marked = yield* markOptedInProviderSessionsForContinuation;

    assert.deepEqual(marked, [optedIn.threadId]);
    const rows = yield* markerRows;
    assert.deepEqual(
      rows.map(({ effect_id: _, ...row }) => row),
      [
        {
          thread_id: optedIn.threadId,
          status: "pending",
          source_run_id: optedIn.runId,
          prepared_for_restart: 1,
          continue_without_preference: 0,
        },
      ],
    );
    // A repeated preparation reuses the pending marker instead of adding another.
    assert.deepEqual(yield* markOptedInProviderSessionsForContinuation, [optedIn.threadId]);
    assert.deepEqual(
      (yield* markerRows).map((row) => row.effect_id),
      [rows[0]!.effect_id],
    );

    yield* clearProviderSessionContinuationMarkers(marked);
    assert.deepEqual(
      (yield* markerRows).map((row) => row.status),
      ["cancelled"],
    );
  }).pipe(Effect.provide(settingsLayer)),
);

it.effect(
  "marks every running thread and upgrades an opted-in marker to continue without preference",
  () =>
    Effect.gen(function* () {
      const optedIn = yield* seedRunningThread("opted-in", optedInProject);
      const optedOut = yield* seedRunningThread("opted-out", optedOutProject);
      yield* markOptedInProviderSessionsForContinuation;
      const [prior] = yield* markerRows;

      const marked = yield* markRunningProviderSessionsForContinuation;

      assert.sameMembers([...marked], [optedIn.threadId, optedOut.threadId]);
      const rows = yield* markerRows;
      assert.deepEqual(
        rows.map((row) => [row.thread_id, row.status, row.continue_without_preference]),
        [
          [optedIn.threadId, "pending", 1],
          [optedOut.threadId, "pending", 1],
        ],
      );
      // The opted-in marker is updated in place rather than duplicated.
      assert.equal(rows[0]!.effect_id, prior!.effect_id);

      yield* clearProviderSessionContinuationMarkers(marked);
      assert.deepEqual(
        (yield* markerRows).map((row) => row.status),
        ["cancelled", "cancelled"],
      );
    }).pipe(Effect.provide(settingsLayer)),
);

it.effect("rolls back every marker in a preparation that fails part way", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const first = yield* seedRunningThread("a-first", optedInProject);
    yield* markOptedInProviderSessionsForContinuation;
    const second = yield* seedRunningThread("b-second", optedInProject);
    // Preparation visits threads in recovery order; the upgrade below must precede the failure.
    assert.deepEqual(
      [...(yield* projections.getRecoveryThreadIds("runtime"))],
      [first.threadId, second.threadId],
    );
    // SQLite triggers cannot bind parameters; the fixture's thread ID is a fixed literal.
    yield* sql.unsafe(`CREATE TEMP TRIGGER fail_second_marker
      BEFORE INSERT ON orchestration_v2_effect_outbox
      WHEN NEW.thread_id = '${second.threadId}'
      BEGIN SELECT RAISE(ABORT, 'synthetic marker failure'); END`);

    const failure = yield* Effect.flip(markRunningProviderSessionsForContinuation);

    assert.equal(failure._tag, "EventSinkWriteError");
    assert.include(Cause.pretty(Cause.fail(failure)), "synthetic marker failure");
    // The first thread's upgrade and any second marker rolled back with the failed write.
    assert.deepEqual(
      (yield* markerRows).map((row) => [
        row.thread_id,
        row.status,
        row.continue_without_preference,
      ]),
      [[first.threadId, "pending", 0]],
    );
  }).pipe(Effect.provide(layer())),
);
