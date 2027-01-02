import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ThreadId,
  ProjectId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  backgroundWorkHoldsCompletion,
  hasPendingBackgroundSubagent,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import {
  LegacyPreparationFailureDecision,
  type RecordedRun,
} from "../../orchestration-v2/RecordedTypes.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
const decodeLegacyFailureDecision = Schema.decodeEffect(LegacyPreparationFailureDecision);
const providerInstanceId = ProviderInstanceId.make("synthetic-provider");
const modelSelection: ModelSelection = { instanceId: providerInstanceId, model: "synthetic-model" };
function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: `Thread ${threadId}`,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const cases = [
  { backend: "Jones reference memory", layer: ProjectionStore.layerMemory },
  {
    backend: "SQLite memory database",
    layer: ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
  },
];
it.effect.each(cases)(
  "$backend: counts archived threads while excluding them from the active index",
  ({ layer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      const thread = makeThread(ThreadId.make("memory-parity-thread"), now);
      yield* store.apply({
        id: EventId.make("memory-create"),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
      });
      assert.equal(yield* store.countThreads(), 1);
      assert.deepEqual(
        (yield* store.listActiveShellIndex()).map((entry) => [entry.id, entry.mayBeLive]),
        [[thread.id, false]],
      );
      const archived = { ...thread, archivedAt: now };
      yield* store.apply({
        id: EventId.make("memory-archive"),
        type: "thread.archived",
        threadId: thread.id,
        occurredAt: now,
        payload: archived,
      });
      assert.equal(yield* store.countThreads(), 1);
      assert.deepEqual(yield* store.listActiveShellIndex(), []);
      yield* store.apply({
        id: EventId.make("memory-delete"),
        type: "thread.deleted",
        threadId: thread.id,
        occurredAt: now,
        payload: { ...archived, deletedAt: now },
      });
      assert.equal(yield* store.countThreads(), 0);
      assert.deepEqual(yield* store.listActiveShellIndex(), []);
    }).pipe(Effect.provide(layer)),
);
it.effect.each(cases)(
  "$backend: held queued work remains live until its recorded cancellation",
  ({ layer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      const thread = makeThread(ThreadId.make("memory-held-thread"), now);
      assert.isNull(yield* store.findThread(thread.id));
      assert.equal(yield* store.getRunCount(thread.id), 0);
      yield* store.apply({
        id: EventId.make("held-create"),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
      });
      const run: OrchestrationV2Run = {
        id: RunId.make("held-run"),
        threadId: thread.id,
        ordinal: 1,
        status: "queued",
        queueHeld: true,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("memory-held-message"),
        rootNodeId: null,
        activeAttemptId: null,
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* store.apply({
        id: EventId.make("held-run-create"),
        type: "run.created",
        threadId: thread.id,
        runId: run.id,
        occurredAt: now,
        payload: run,
      });
      assert.equal((yield* store.findThread(thread.id))?.id, thread.id);
      assert.equal(yield* store.getRunCount(thread.id), 1);
      assert.deepEqual(
        (yield* store.getHeldQueuedRuns(thread.id)).map((entry) => entry.id),
        [run.id],
      );
      assert.equal((yield* store.listActiveShellIndex())[0]?.mayBeLive, true);
      assert.equal(yield* store.canStartQueuedRun(thread.id), false);
      yield* store.apply({
        id: EventId.make("held-run-cancel"),
        type: "run.updated",
        threadId: thread.id,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "cancelled", completedAt: now },
      });
      assert.deepEqual(yield* store.getHeldQueuedRuns(thread.id), []);
      assert.equal((yield* store.listActiveShellIndex())[0]?.mayBeLive, false);
      const fork = makeThread(ThreadId.make("memory-held-fork"), now);
      yield* store.apply({
        id: EventId.make("held-run-fork"),
        type: "thread.created",
        threadId: fork.id,
        occurredAt: now,
        payload: { ...fork, forkedFrom: { type: "run", threadId: thread.id, runId: run.id } },
      });
      yield* store.apply({
        id: EventId.make("held-run-rewind"),
        type: "run.updated",
        threadId: thread.id,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "rolled_back", completedAt: now },
      });
      assert.deepEqual(yield* store.getForkSourceRunIds(fork.id), [run.id]);
      assert.equal(yield* store.getRunCount(fork.id), 0);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(cases)(
  "$backend: projects only the displayed run's attributed provider settlement",
  ({ layer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      const thread = makeThread(ThreadId.make("memory-settlement-thread"), now);
      const runId = RunId.make("memory-settlement-run");
      const attemptId = RunAttemptId.make("memory-settlement-attempt");
      const rootNodeId = NodeId.make("memory-settlement-root");
      const providerThreadId = ProviderThreadId.make("memory-settlement-provider-thread");
      const providerTurnId = ProviderTurnId.make("memory-settlement-provider-turn");
      yield* store.apply({
        id: EventId.make("memory-settlement-create"),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
      });
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: thread.id,
        ordinal: 1,
        status: "waiting",
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make("memory-settlement-message"),
        rootNodeId,
        activeAttemptId: attemptId,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* store.apply({
        id: EventId.make("memory-settlement-run-create"),
        type: "run.created",
        threadId: thread.id,
        runId,
        occurredAt: now,
        payload: run,
      });
      const providerSettlement = {
        runAttemptId: attemptId,
        providerTurnId,
        status: "completed" as const,
        completedAt: now,
      };
      yield* store.apply({
        id: EventId.make("memory-settlement-attempt-create"),
        type: "run-attempt.created",
        threadId: thread.id,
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
          status: "completed",
          startedAt: now,
          completedAt: now,
          providerSettlement,
        },
      });
      assert.deepEqual(
        (yield* store.getThreadShell(thread.id))?.latestRunProviderSettlement,
        providerSettlement,
      );
      assert.deepEqual(
        (yield* store.getShellSnapshot()).threads[0]?.latestRunProviderSettlement,
        providerSettlement,
      );
      assert.deepEqual(
        (yield* store.getThreadSnapshotWindow(thread.id, { rowLimit: 1 })).projection.attempts[0]
          ?.providerSettlement,
        providerSettlement,
      );
      assert.deepEqual(
        (yield* store.getRunProviderRecords(thread.id, runId, rootNodeId)).attempts[0]
          ?.providerSettlement,
        providerSettlement,
      );
      yield* store.apply({
        id: EventId.make("memory-settlement-unattributed-run"),
        type: "run.updated",
        threadId: thread.id,
        runId,
        occurredAt: now,
        payload: { ...run, activeAttemptId: null },
      });
      assert.isUndefined((yield* store.getThreadShell(thread.id))?.latestRunProviderSettlement);
      assert.isUndefined((yield* store.getShellSnapshot()).threads[0]?.latestRunProviderSettlement);
    }).pipe(Effect.provide(layer)),
);

const integrityMessages = (value: unknown): ReadonlyArray<string> =>
  typeof value === "object" && value !== null
    ? [
        ...("message" in value && typeof value.message === "string" ? [value.message] : []),
        ...("cause" in value ? integrityMessages(value.cause) : []),
      ]
    : [];

it.effect.each(cases)(
  "$backend: rejects unauthenticated workspace-failure provenance and keeps the run unchanged",
  ({ layer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      const thread = makeThread(ThreadId.make("memory-integrity-thread"), now);
      const runId = RunId.make("memory-integrity-run");
      yield* store.apply({
        id: EventId.make("memory-integrity-create"),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
      });
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: thread.id,
        ordinal: 1,
        status: "preparing",
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("memory-integrity-message"),
        rootNodeId: null,
        activeAttemptId: null,
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* store.apply({
        id: EventId.make("memory-integrity-run-create"),
        type: "run.created",
        threadId: thread.id,
        runId,
        occurredAt: now,
        payload: run,
      });
      const anchors = {
        claimEventId: "memory-integrity:claim",
        claimSequence: 1,
        claimReceiptSequence: 1,
        birthEventId: "memory-integrity:birth",
        birthSequence: 2,
        birthReceiptSequence: 2,
      };
      // A schema-valid decision that no recorded legacy preparation authenticates.
      const decision = yield* decodeLegacyFailureDecision({
        version: 1,
        status: "known_workspace_failure",
        policy: {
          version: 1,
          createCommandId: "memory-integrity:create",
          birthCommandId: "memory-integrity:create:initial-message",
          releaseCommandId: "memory-integrity:release",
          projectId: thread.projectId,
          threadId: thread.id,
          messageId: run.userMessageId,
          payloadHash: "memory-integrity",
          ownsNewThread: true,
          runId,
        },
        ...anchors,
        preparationGeneration: "memory-integrity-generation",
        projectWorkspaceRoot: "/memory-integrity",
        workspacePath: "/memory-integrity",
        failedEffectId: "memory-integrity-effect",
        failedInputHash: "memory-integrity-hash",
        outcomeCommandId: "memory-integrity:outcome",
        outcomeEventId: "memory-integrity:outcome:event",
        outcomeEventSequence: 3,
        outcomeReceiptSequence: 3,
        failureCommandId: "memory-integrity:create:fail",
        evidenceEventId: "memory-integrity-forged",
      });
      const forged: RecordedRun = {
        ...run,
        status: "failed",
        completedAt: now,
        legacyPreparationFailureDecision: decision,
      };
      const exit = yield* store
        .apply({
          id: EventId.make("memory-integrity-forged"),
          type: "run.updated",
          threadId: thread.id,
          runId,
          occurredAt: now,
          payload: forged,
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit))
        assert.isTrue(
          integrityMessages(Cause.squash(exit.cause)).some((message) =>
            /Malformed or replaced legacy workspace-failure provenance/.test(message),
          ),
        );
      const [stored] = (yield* store.getThreadProjection(thread.id)).runs;
      assert.equal(stored?.status, "preparing");
      assert.isNull(stored?.completedAt);
      if (store.legacyRecords !== undefined && stored !== undefined)
        assert.isUndefined(
          (yield* store.legacyRecords.run(stored)).legacyPreparationFailureDecision,
        );
    }).pipe(Effect.provide(layer)),
);

it.effect.each(cases)(
  "$backend: app-owned running subagent omits owning providerInstanceId while provider-native keeps it",
  ({ layer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      const driver = ProviderDriverKind.make("codex");
      const thread = makeThread(ThreadId.make("memory-subagent-owner-thread"), now);
      const providerThreadId = ProviderThreadId.make("memory-subagent-owner-provider-thread");
      const runId = RunId.make("memory-subagent-owner-run");
      yield* store.apply({
        id: EventId.make("memory-subagent-owner-create"),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, activeProviderThreadId: providerThreadId },
      });
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: thread.id,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      yield* store.apply({
        id: EventId.make("memory-subagent-owner-provider"),
        type: "provider-thread.updated",
        threadId: thread.id,
        occurredAt: now,
        payload: providerThread,
      });
      const interruptedRun: OrchestrationV2Run = {
        id: runId,
        threadId: thread.id,
        ordinal: 1,
        status: "interrupted",
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make("memory-subagent-owner-message"),
        rootNodeId: NodeId.make("memory-subagent-owner-root"),
        activeAttemptId: null,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* store.apply({
        id: EventId.make("memory-subagent-owner-run"),
        type: "run.created",
        threadId: thread.id,
        runId,
        occurredAt: now,
        payload: interruptedRun,
      });

      const appOwnedSubagentId = NodeId.make("node:app-owned-child");
      const appOwnedItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("item:app-owned-child"),
        threadId: thread.id,
        runId,
        nodeId: appOwnedSubagentId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: "App-owned child",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: appOwnedSubagentId,
        origin: "app_owned",
        driver,
        providerInstanceId,
        childThreadId: ThreadId.make("thread:app-owned-child"),
        prompt: "Do app-owned work",
        result: null,
      };
      yield* store.apply({
        id: EventId.make("memory-subagent-owner-app-item"),
        type: "turn-item.updated",
        threadId: thread.id,
        runId,
        occurredAt: now,
        payload: appOwnedItem,
      });

      const readAllPendingTasks = Effect.gen(function* () {
        const fromGet = (yield* store.getThreadShell(thread.id))?.pendingBackgroundTasks ?? [];
        const fromSnapshot =
          (yield* store.getShellSnapshot()).threads.find((entry) => entry.id === thread.id)
            ?.pendingBackgroundTasks ?? [];
        assert.deepEqual(fromSnapshot, fromGet);
        return fromGet;
      });

      const appOwnedOnly = yield* readAllPendingTasks;
      assert.deepEqual(appOwnedOnly, [
        {
          taskId: appOwnedSubagentId,
          runId,
          description: "App-owned child",
          nativeItemId: appOwnedItem.id,
          kind: "subagent",
          childThreadId: ThreadId.make("thread:app-owned-child"),
        },
      ]);
      assert.isTrue(backgroundWorkHoldsCompletion(appOwnedOnly));
      assert.isFalse(hasPendingBackgroundSubagent(appOwnedOnly, providerInstanceId));

      const nativeSubagentId = NodeId.make("node:provider-native-child");
      const nativeItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("item:provider-native-child"),
        threadId: thread.id,
        runId,
        nodeId: nativeSubagentId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running",
        title: "Provider-native child",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: nativeSubagentId,
        origin: "provider_native",
        driver,
        providerInstanceId,
        childThreadId: ThreadId.make("thread:provider-native-child"),
        prompt: "Do native work",
        result: null,
      };
      yield* store.apply({
        id: EventId.make("memory-subagent-owner-native-item"),
        type: "turn-item.updated",
        threadId: thread.id,
        runId,
        occurredAt: now,
        payload: nativeItem,
      });

      const bothTasks = yield* readAllPendingTasks;
      assert.deepEqual(bothTasks, [
        {
          taskId: appOwnedSubagentId,
          runId,
          description: "App-owned child",
          nativeItemId: appOwnedItem.id,
          kind: "subagent",
          childThreadId: ThreadId.make("thread:app-owned-child"),
        },
        {
          taskId: nativeItem.id,
          runId,
          description: "Provider-native child",
          kind: "subagent",
          providerInstanceId,
          childThreadId: ThreadId.make("thread:provider-native-child"),
        },
      ]);
      assert.isTrue(backgroundWorkHoldsCompletion(bothTasks));
      assert.isTrue(hasPendingBackgroundSubagent(bothTasks, providerInstanceId));
    }).pipe(Effect.provide(layer)),
);

it.effect.each(cases)(
  "$backend: getThreadRecords honors latestStartedRunOnly, runStatuses, providerThreadIds, and omitSettledSubagents with SQLite parity",
  ({ layer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const driver = ProviderDriverKind.make("codex");
      const t0 = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      const t1 = DateTime.makeUnsafe("2026-01-01T00:01:00Z");
      const t2 = DateTime.makeUnsafe("2026-01-01T00:02:00Z");
      const t3 = DateTime.makeUnsafe("2026-01-01T00:03:00Z");
      const thread = makeThread(ThreadId.make("memory-filter-parity-thread"), t0);
      const childThread = makeThread(ThreadId.make("memory-filter-parity-child"), t0);

      yield* store.apply({
        id: EventId.make("fp:thread"),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: t0,
        payload: thread,
      });
      yield* store.apply({
        id: EventId.make("fp:child-thread"),
        type: "thread.created",
        threadId: childThread.id,
        occurredAt: t0,
        payload: childThread,
      });

      const makeRun = (
        id: string,
        ordinal: number,
        status: OrchestrationV2Run["status"],
        overrides: Partial<OrchestrationV2Run> = {},
      ): OrchestrationV2Run => ({
        id: RunId.make(id),
        threadId: thread.id,
        ordinal,
        status,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`msg:${id}`),
        rootNodeId: null,
        activeAttemptId: null,
        requestedAt: t0,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        ...overrides,
      });

      const runs: ReadonlyArray<OrchestrationV2Run> = [
        makeRun("run:1-completed", 1, "completed", { startedAt: t0, completedAt: t1 }),
        makeRun("run:2-cancelled-started", 2, "cancelled", { startedAt: t1, completedAt: t2 }),
        makeRun("run:3-restart-cont", 3, "cancelled", {
          startedAt: null,
          completedAt: t2,
          restartContinuationOfRunId: RunId.make("run:1-completed"),
        }),
        makeRun("run:4-cancelled-unstarted", 4, "cancelled", { startedAt: null, completedAt: t3 }),
        makeRun("run:5-queued", 5, "queued", { startedAt: null, completedAt: null }),
        makeRun("run:6-running", 6, "running", { startedAt: t2, completedAt: null }),
      ];
      for (const run of runs) {
        yield* store.apply({
          id: EventId.make(`fp:run:${run.id}`),
          type: "run.created",
          threadId: thread.id,
          runId: run.id,
          occurredAt: t0,
          payload: run,
        });
      }

      // latestStartedRunOnly picks highest-ordinal started run (run:6-running).
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["runs"], {
          latestStartedRunOnly: true,
        })).runs.map((run) => run.id),
        [RunId.make("run:6-running")],
      );

      // runStatuses alone filters strictly and orders by ordinal ASC.
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["runs"], {
          runStatuses: ["completed", "queued"],
        })).runs.map((run) => run.id),
        [RunId.make("run:1-completed"), RunId.make("run:5-queued")],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["runs"], { runStatuses: [] })).runs,
        [],
      );
      // includeLatestRun keeps highest-ordinal non-unstarted-cancelled run even when runStatuses omits it.
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["runs"], {
          runStatuses: ["completed"],
          includeLatestRun: true,
        })).runs.map((run) => run.id),
        [RunId.make("run:1-completed"), RunId.make("run:6-running")],
      );
      // includeLatestExecutedRun keeps latest executed run (completedAt IS NULL sorts before non-null).
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["runs"], {
          runStatuses: [],
          includeLatestExecutedRun: true,
        })).runs.map((run) => run.id),
        [RunId.make("run:6-running")],
      );
      // latestRunLimit unions N highest-ordinal runs with runStatuses, sorted by ordinal ASC.
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["runs"], {
          runStatuses: ["completed"],
          latestRunLimit: 2,
        })).runs.map((run) => run.id),
        [RunId.make("run:1-completed"), RunId.make("run:5-queued"), RunId.make("run:6-running")],
      );

      // Update run:6-running to cancelled-before-start so latestStartedRunOnly must fall back to
      // run:3-restart-cont (cancelled without startedAt, but with restartContinuationOfRunId!).
      yield* store.apply({
        id: EventId.make("fp:run:6-cancel"),
        type: "run.updated",
        threadId: thread.id,
        runId: RunId.make("run:6-running"),
        occurredAt: t3,
        payload: makeRun("run:6-running", 6, "cancelled", { startedAt: null, completedAt: t3 }),
      });
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["runs"], {
          latestStartedRunOnly: true,
        })).runs.map((run) => run.id),
        [RunId.make("run:3-restart-cont")],
      );

      // Provider threads: direct + subagent-linked on child thread, filtered by providerThreadIds
      // and ordered by COALESCE(first_run_ordinal, 0) ASC, provider_thread_id ASC.
      const ptB = ProviderThreadId.make("pt:b");
      const ptA = ProviderThreadId.make("pt:a");
      const ptChild = ProviderThreadId.make("pt:child");
      const makePt = (
        id: ProviderThreadId,
        appThreadId: ThreadId,
        firstRunOrdinal: number | null,
      ): OrchestrationV2ProviderThread => ({
        id,
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal,
        lastRunOrdinal: firstRunOrdinal,
        handoffIds: [],
        forkedFrom: null,
        createdAt: t0,
        updatedAt: t0,
      });
      yield* store.apply({
        id: EventId.make("fp:pt:b"),
        type: "provider-thread.updated",
        threadId: thread.id,
        occurredAt: t0,
        payload: makePt(ptB, thread.id, 2),
      });
      yield* store.apply({
        id: EventId.make("fp:pt:a"),
        type: "provider-thread.updated",
        threadId: thread.id,
        occurredAt: t0,
        payload: makePt(ptA, thread.id, null),
      });
      yield* store.apply({
        id: EventId.make("fp:pt:child"),
        type: "provider-thread.updated",
        threadId: childThread.id,
        occurredAt: t0,
        payload: makePt(ptChild, childThread.id, 1),
      });

      // Subagents covering all unsettled/settled cases and ordering by COALESCE(started_at, ''), id ASC.
      const parentNodeId = NodeId.make("node:parent");
      const baseSubagent = {
        threadId: thread.id,
        parentNodeId,
        createdBy: "agent" as const,
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        title: null,
        model: null,
        result: null,
      };
      const subagents: ReadonlyArray<
        Extract<Parameters<typeof store.apply>[0], { readonly type: "subagent.updated" }>["payload"]
      > = [
        // 1. Open native subagent -> unsettled
        {
          ...baseSubagent,
          id: NodeId.make("sub:1-open"),
          runId: RunId.make("run:1-completed"),
          origin: "provider_native",
          providerThreadId: ptChild,
          childThreadId: childThread.id,
          prompt: "open",
          status: "running",
          startedAt: t2,
          completedAt: null,
          updatedAt: t2,
        },
        // 2. Ended native subagent in completed run (no delivery state) -> SETTLED
        {
          ...baseSubagent,
          id: NodeId.make("sub:2-native-ended"),
          runId: RunId.make("run:1-completed"),
          origin: "provider_native",
          prompt: "native ended",
          status: "completed",
          startedAt: t0,
          completedAt: t1,
          updatedAt: t1,
        },
        // 3. Ended app-owned subagent with NO delivery state -> unsettled
        {
          ...baseSubagent,
          id: NodeId.make("sub:3-app-no-delivery"),
          runId: RunId.make("run:1-completed"),
          origin: "app_owned",
          prompt: "app no delivery",
          status: "completed",
          startedAt: null,
          completedAt: t1,
          updatedAt: t1,
        },
        // 4. Ended app-owned subagent with owed delivery ("pending") -> unsettled
        {
          ...baseSubagent,
          id: NodeId.make("sub:4-app-owed"),
          runId: RunId.make("run:1-completed"),
          origin: "app_owned",
          prompt: "app owed",
          status: "completed",
          startedAt: t1,
          completedAt: t1,
          updatedAt: t1,
          completionDelivery: { state: "pending", observedByRunId: null },
        },
        // 5. Ended app-owned subagent with settled delivery ("delivered") in completed run -> SETTLED
        {
          ...baseSubagent,
          id: NodeId.make("sub:5-app-delivered"),
          runId: RunId.make("run:1-completed"),
          origin: "app_owned",
          prompt: "app delivered",
          status: "completed",
          startedAt: t0,
          completedAt: t1,
          updatedAt: t1,
          completionDelivery: { state: "delivered", observedByRunId: null },
        },
        // 6. Ended app-owned subagent with settled delivery ("disposed") in ACTIVE queued run -> unsettled
        {
          ...baseSubagent,
          id: NodeId.make("sub:6-active-run"),
          runId: RunId.make("run:5-queued"),
          origin: "app_owned",
          prompt: "in active run",
          status: "failed",
          startedAt: t1,
          completedAt: t1,
          updatedAt: t1,
          completionDelivery: { state: "disposed", observedByRunId: null },
        },
      ];
      for (const subagent of subagents) {
        yield* store.apply({
          id: EventId.make(`fp:sub:${subagent.id}`),
          type: "subagent.updated",
          threadId: thread.id,
          ...(subagent.runId === null ? {} : { runId: subagent.runId }),
          nodeId: subagent.id,
          occurredAt: t1,
          payload: subagent,
        });
      }

      // providerThreadIds filtering & ordering (null firstRunOrdinal treated as 0, before 1 and 2).
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["providerThreads"])).providerThreads.map(
          (row) => row.id,
        ),
        [ptA, ptChild, ptB],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["providerThreads"], {
          providerThreadIds: [ptB, ptChild],
        })).providerThreads.map((row) => row.id),
        [ptChild, ptB],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["providerThreads"], {
          providerThreadIds: [],
        })).providerThreads,
        [],
      );

      // omitSettledSubagents: true
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["subagents"], {
          omitSettledSubagents: true,
        })).subagents.map((row) => row.id),
        [
          NodeId.make("sub:3-app-no-delivery"),
          NodeId.make("sub:4-app-owed"),
          NodeId.make("sub:6-active-run"),
          NodeId.make("sub:1-open"),
        ],
      );

      // omitSettledSubagents: { except } keeps named settled subagents in exact SQLite order.
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["subagents"], {
          omitSettledSubagents: { except: [NodeId.make("sub:5-app-delivered")] },
        })).subagents.map((row) => row.id),
        [
          NodeId.make("sub:3-app-no-delivery"),
          NodeId.make("sub:5-app-delivered"),
          NodeId.make("sub:4-app-owed"),
          NodeId.make("sub:6-active-run"),
          NodeId.make("sub:1-open"),
        ],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect.each(cases)(
  "$backend: getThreadRecords honors subagentRemoteResult filters with SQLite parity",
  ({ layer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const driver = ProviderDriverKind.make("codex");
      const t0 = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      const t1 = DateTime.makeUnsafe("2026-01-01T00:01:00Z");
      const t2 = DateTime.makeUnsafe("2026-01-01T00:02:00Z");
      const thread = makeThread(ThreadId.make("memory-remote-result-parent"), t0);
      const runId = RunId.make("memory-remote-result-parent-run");

      yield* store.apply({
        id: EventId.make("rr:thread"),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: t0,
        payload: thread,
      });
      yield* store.apply({
        id: EventId.make("rr:run"),
        type: "run.created",
        threadId: thread.id,
        runId,
        occurredAt: t0,
        payload: {
          id: runId,
          threadId: thread.id,
          ordinal: 1,
          status: "completed",
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("rr:msg"),
          rootNodeId: null,
          activeAttemptId: null,
          requestedAt: t0,
          startedAt: t0,
          completedAt: t1,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const remoteEnvA = EnvironmentId.make("env:peer-a");
      const remoteEnvB = EnvironmentId.make("env:peer-b");
      const remoteThreadA = ThreadId.make("thread:remote-a");
      const remoteThreadB = ThreadId.make("thread:remote-b");
      const remoteRunA = RunId.make("run:remote-a");
      const remoteRunB = RunId.make("run:remote-b");
      const parentNodeId = NodeId.make("node:rr-parent");

      const baseSubagent = {
        threadId: thread.id,
        runId,
        parentNodeId,
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        title: null,
        model: null,
        status: "completed" as const,
        result: "remote answer",
        completedAt: t2,
        updatedAt: t2,
      };

      const subagents: ReadonlyArray<
        Extract<Parameters<typeof store.apply>[0], { readonly type: "subagent.updated" }>["payload"]
      > = [
        // Task A (owner without completionDelivery yet): included by unshared, excluded by shared.
        {
          ...baseSubagent,
          id: NodeId.make("sub:a-owner-no-delivery"),
          prompt: "owner without delivery",
          startedAt: t0,
          remoteChild: { environmentId: remoteEnvA, threadId: remoteThreadA, label: "Peer A" },
          remoteResultRunId: remoteRunA,
        },
        // Task A (owner with pending unshared delivery): included by unshared, excluded by shared.
        {
          ...baseSubagent,
          id: NodeId.make("sub:a-owner-pending"),
          prompt: "owner pending",
          startedAt: t1,
          remoteChild: { environmentId: remoteEnvA, threadId: remoteThreadA, label: "Peer A" },
          remoteResultRunId: remoteRunA,
          completionDelivery: { state: "pending", observedByRunId: null },
        },
        // Matching remote result but disposed (unshared): excluded by both unshared and shared.
        {
          ...baseSubagent,
          id: NodeId.make("sub:a-disposed-unshared"),
          prompt: "disposed unshared",
          startedAt: t1,
          remoteChild: { environmentId: remoteEnvA, threadId: remoteThreadA, label: "Peer A" },
          remoteResultRunId: remoteRunA,
          completionDelivery: { state: "disposed", observedByRunId: null },
        },
        // Matching remote result with sharedRemoteResult=true (pending): excluded by unshared, included by shared.
        {
          ...baseSubagent,
          id: NodeId.make("sub:a-shared-pending"),
          prompt: "shared pending",
          startedAt: t0,
          remoteChild: { environmentId: remoteEnvA, threadId: remoteThreadA, label: "Peer A" },
          remoteResultRunId: remoteRunA,
          completionDelivery: {
            state: "pending",
            observedByRunId: null,
            sharedRemoteResult: true,
          },
        },
        // Matching remote result with sharedRemoteResult=true and state="disposed": excluded by unshared,
        // INCLUDED by shared (SQLite does not filter completion_delivery_state when shared is true).
        {
          ...baseSubagent,
          id: NodeId.make("sub:a-shared-disposed"),
          prompt: "shared disposed",
          startedAt: t1,
          remoteChild: { environmentId: remoteEnvA, threadId: remoteThreadA, label: "Peer A" },
          remoteResultRunId: remoteRunA,
          completionDelivery: {
            state: "disposed",
            observedByRunId: null,
            sharedRemoteResult: true,
          },
        },
        // Task B: different remoteResultRunId on the same parent thread.
        {
          ...baseSubagent,
          id: NodeId.make("sub:b-other-run"),
          prompt: "other run",
          startedAt: t0,
          remoteChild: { environmentId: remoteEnvA, threadId: remoteThreadA, label: "Peer A" },
          remoteResultRunId: remoteRunB,
          completionDelivery: { state: "pending", observedByRunId: null },
        },
        // Task B: different remoteChild.threadId.
        {
          ...baseSubagent,
          id: NodeId.make("sub:b-other-thread"),
          prompt: "other thread",
          startedAt: t0,
          remoteChild: { environmentId: remoteEnvA, threadId: remoteThreadB, label: "Peer A" },
          remoteResultRunId: remoteRunA,
        },
        // Task B: different remoteChild.environmentId.
        {
          ...baseSubagent,
          id: NodeId.make("sub:b-other-env"),
          prompt: "other env",
          startedAt: t0,
          remoteChild: { environmentId: remoteEnvB, threadId: remoteThreadA, label: "Peer B" },
          remoteResultRunId: remoteRunA,
        },
        // Task B: missing remoteChild.
        {
          ...baseSubagent,
          id: NodeId.make("sub:b-no-remote-child"),
          prompt: "no remote child",
          startedAt: t0,
          remoteResultRunId: remoteRunA,
        },
        // Task B: missing remoteResultRunId.
        {
          ...baseSubagent,
          id: NodeId.make("sub:b-no-result-run"),
          prompt: "no result run",
          startedAt: t0,
          remoteChild: { environmentId: remoteEnvA, threadId: remoteThreadA, label: "Peer A" },
        },
        // Task B: purely local unclaimed subagent (no remote fields).
        {
          ...baseSubagent,
          id: NodeId.make("sub:b-local-unclaimed"),
          prompt: "local unclaimed",
          startedAt: t0,
        },
      ];

      for (const subagent of subagents) {
        yield* store.apply({
          id: EventId.make(`rr:sub:${subagent.id}`),
          type: "subagent.updated",
          threadId: thread.id,
          runId,
          nodeId: subagent.id,
          occurredAt: t1,
          payload: subagent,
        });
      }

      // Unshared lookup for Task A's (envA, threadA, runA) returns only matching non-shared, non-disposed rows.
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["subagents"], {
          subagentRemoteResult: {
            environmentId: remoteEnvA,
            threadId: remoteThreadA,
            runId: remoteRunA,
          },
        })).subagents.map((row) => row.id),
        [NodeId.make("sub:a-owner-no-delivery"), NodeId.make("sub:a-owner-pending")],
      );

      // Shared lookup for Task A's (envA, threadA, runA) returns only matching sharedRemoteResult=true rows,
      // including disposed ones.
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["subagents"], {
          subagentRemoteResult: {
            environmentId: remoteEnvA,
            threadId: remoteThreadA,
            runId: remoteRunA,
            shared: true,
          },
        })).subagents.map((row) => row.id),
        [NodeId.make("sub:a-shared-pending"), NodeId.make("sub:a-shared-disposed")],
      );

      // Unshared lookup for Task B's (envA, threadA, runB) isolates Task B from Task A.
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["subagents"], {
          subagentRemoteResult: {
            environmentId: remoteEnvA,
            threadId: remoteThreadA,
            runId: remoteRunB,
          },
        })).subagents.map((row) => row.id),
        [NodeId.make("sub:b-other-run")],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(thread.id, ["subagents"], {
          subagentRemoteResult: {
            environmentId: remoteEnvA,
            threadId: remoteThreadA,
            runId: remoteRunB,
            shared: true,
          },
        })).subagents,
        [],
      );
    }).pipe(Effect.provide(layer)),
);
