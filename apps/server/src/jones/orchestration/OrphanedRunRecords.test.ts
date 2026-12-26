import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import {
  changesPlannedControl,
  type PlannedThreadSnapshot,
} from "../updates/plannedContinuityPolicy.ts";
import * as Fixture from "./OrphanedRunRecords.testkit.ts";
import * as OrphanedRunRecords from "./OrphanedRunRecords.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ProviderAdapterShape } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Stream from "effect/Stream";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderRuntimeRecovery from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import { layerNoTaskFolders } from "./ProviderTurnStart.testkit.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as AuthSessions from "../../persistence/AuthSessions.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(Sqlite.layerMemory),
);
const eventLayer = Layer.merge(EventSink.layer, layerIdAllocatorWithRandom).pipe(
  Layer.provideMerge(stores),
);
const testLayer = OrphanedRunRecords.layer.pipe(Layer.provideMerge(eventLayer));

// Read the projection rows directly: deleted threads have no readable thread projection.
const statusOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string; status: string }>`
      SELECT run_id AS id, status FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}
      UNION ALL SELECT node_id, status FROM orchestration_v2_projection_nodes WHERE thread_id = ${threadId}
      UNION ALL SELECT provider_turn_id, status FROM orchestration_v2_projection_provider_turns
        WHERE thread_id = ${threadId}
      UNION ALL SELECT turn_item_id, status FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
      UNION ALL SELECT subagent_id, status FROM orchestration_v2_projection_subagents
        WHERE thread_id = ${threadId}`;
    return new Map(rows.map((row) => [row.id, row.status]));
  });

/** A thread whose single run has `status`, with a running provider turn, tool call and reasoning item under it. */
const singleRunThread = (
  prefix: string,
  status: OrchestrationV2Run["status"],
  now: DateTime.Utc,
) => {
  const threadId = ThreadId.make(`${prefix}:thread`);
  const providerThreadId = ProviderThreadId.make(`${prefix}:provider-thread`);
  const runId = RunId.make(`${prefix}:run`);
  const attemptId = RunAttemptId.make(`${prefix}:attempt`);
  const rootNodeId = NodeId.make(`${prefix}:node:root`);
  const providerTurnId = ProviderTurnId.make(`${prefix}:provider-turn`);
  const toolNodeId = NodeId.make(`${prefix}:node:tool`);
  const itemId = TurnItemId.make(`${prefix}:item:reasoning`);
  const ended = ["completed", "interrupted", "failed", "cancelled"].includes(status);
  const common = { threadId, providerThreadId, now };
  const events: Array<OrchestrationV2DomainEvent> = [
    Fixture.threadCreated(threadId, now, providerThreadId),
    Fixture.providerThreadUpdated(threadId, providerThreadId, now),
    Fixture.runUpdated(
      Fixture.makeRun({
        ...common,
        id: runId,
        ordinal: 1,
        status,
        rootNodeId,
        activeAttemptId: attemptId,
      }),
    ),
    Fixture.attemptCreated({
      ...common,
      runId,
      id: attemptId,
      rootNodeId,
      providerTurnId,
      status: ended ? "completed" : "running",
    }),
    Fixture.nodeUpdated(
      Fixture.makeNode({
        ...common,
        id: rootNodeId,
        runId,
        rootNodeId,
        kind: "root_turn",
        status: ended ? "completed" : "running",
        providerTurnId,
      }),
    ),
    Fixture.providerTurnUpdated(
      threadId,
      Fixture.makeProviderTurn({
        ...common,
        id: providerTurnId,
        nodeId: rootNodeId,
        runAttemptId: attemptId,
        ordinal: 1,
        status: "running",
      }),
      runId,
    ),
    Fixture.nodeUpdated(
      Fixture.makeNode({
        ...common,
        id: toolNodeId,
        runId,
        rootNodeId,
        kind: "tool_call",
        status: "running",
        providerTurnId,
      }),
    ),
    Fixture.turnItemUpdated(
      Fixture.reasoningItem({
        ...common,
        id: itemId,
        runId,
        nodeId: null,
        providerTurnId,
        ordinal: 1,
        status: "running",
      }),
    ),
  ];
  return {
    events,
    threadId,
    runId,
    rootNodeId,
    providerTurnId,
    toolNodeId,
    itemId,
    providerThreadId,
    common,
  };
};

/** A message `fixture`'s run was steered with, which its agent never reported reading. */
const unreadSteer = (
  fixture: Pick<
    ReturnType<typeof singleRunThread>,
    "threadId" | "runId" | "rootNodeId" | "providerTurnId" | "common"
  >,
  text: string,
) => {
  const { threadId, runId, rootNodeId, providerTurnId, common } = fixture;
  const messageId = MessageId.make(`${threadId}:message:steer`);
  const itemId = IdAllocator.derive.userTurnItem({ messageId });
  const sent = {
    threadId,
    runId,
    nodeId: rootNodeId,
    createdBy: "user" as const,
    creationSource: "web" as const,
    text,
    attachments: [],
    updatedAt: common.now,
  };
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${threadId}:event:steer`),
      type: "message.updated",
      threadId,
      runId,
      nodeId: rootNodeId,
      occurredAt: common.now,
      payload: { ...sent, id: messageId, role: "user", streaming: false, createdAt: common.now },
    },
    Fixture.turnItemUpdated({
      ...sent,
      id: itemId,
      type: "user_message",
      messageId,
      inputIntent: "steer",
      status: "pending",
      providerThreadId: common.providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      title: null,
      startedAt: common.now,
      completedAt: null,
    }),
  ];
  return { itemId, events };
};

it.layer(testLayer)("OrphanedRunRecords", (it) => {
  it.effect.each(["preparing", "starting", "running", "waiting", "queued"] as const)(
    "leaves every record under a %s run open",
    (status) =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const fixture = singleRunThread(`live-${status}`, status, yield* DateTime.now);
        yield* sink.write({ events: fixture.events });
        const before = yield* statusOf(fixture.threadId);

        const summary = yield* (yield* OrphanedRunRecords.OrphanedRunRecords).closeAtStartup;

        assert.deepStrictEqual(yield* statusOf(fixture.threadId), before);
        assert.strictEqual(summary.threads, 0);
      }),
  );

  it.effect(
    "closes an ended run's turn, node and item once, with the exempt recovery receipt",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const events = yield* EventStore.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const service = yield* OrphanedRunRecords.OrphanedRunRecords;
        const fixture = singleRunThread("ended", "failed", yield* DateTime.now);
        yield* sink.write({ events: fixture.events });
        yield* TestClock.adjust("5 minutes");
        const closedAt = yield* DateTime.now;

        const summary = yield* service.closeAtStartup;

        const status = yield* statusOf(fixture.threadId);
        assert.strictEqual(status.get(fixture.providerTurnId), "interrupted");
        assert.strictEqual(status.get(fixture.toolNodeId), "interrupted");
        assert.strictEqual(status.get(fixture.itemId), "interrupted");
        assert.strictEqual(status.get(fixture.rootNodeId), "completed");
        assert.strictEqual(status.get(fixture.runId), "failed");
        assert.deepStrictEqual(summary, {
          threads: 1,
          providerTurns: 1,
          nodes: 1,
          turnItems: 1,
          skipped: 0,
        });

        const commandId = OrphanedRunRecords.orphanedRecordsCommandId(fixture.threadId, closedAt);
        assert.strictEqual(
          commandId,
          `command:runtime-reconcile:orphaned-records:${fixture.threadId}:${DateTime.formatIso(closedAt)}`,
        );
        const receipts = yield* sql<{
          command_id: string;
          command_type: string;
          accepted_at: string;
        }>`SELECT command_id, command_type, accepted_at FROM orchestration_command_receipts
          WHERE command_id = ${commandId}`;
        assert.strictEqual(receipts.length, 1);
        assert.strictEqual(
          receipts[0]!.command_type,
          OrphanedRunRecords.ORPHANED_RECORDS_COMMAND_TYPE,
        );
        // A planned update continuation still resumes across this receipt.
        assert.strictEqual(
          changesPlannedControl(
            receipts[0]!,
            { threadId: fixture.threadId } as PlannedThreadSnapshot,
            new Set(),
          ),
          false,
        );

        const sequence = yield* events.latestSequence();
        yield* TestClock.adjust("5 minutes");
        const again = yield* service.closeAtStartup;
        assert.strictEqual(yield* events.latestSequence(), sequence);
        assert.deepStrictEqual(again, {
          threads: 0,
          providerTurns: 0,
          nodes: 0,
          turnItems: 0,
          skipped: 0,
        });
      }),
  );

  it.effect("leaves delegated tasks and background-capable items to their owners", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const fixture = singleRunThread("owned", "completed", now);
      const { threadId, runId, rootNodeId, providerTurnId, providerThreadId, common } = fixture;
      const taskNodeId = NodeId.make("owned:node:task");
      const commandItemId = TurnItemId.make("owned:item:command");
      const instanceId = ProviderInstanceId.make("codex");
      yield* sink.write({
        events: [
          ...fixture.events,
          Fixture.nodeUpdated(
            Fixture.makeNode({
              ...common,
              id: taskNodeId,
              runId,
              rootNodeId,
              kind: "subagent",
              status: "running",
              providerTurnId,
            }),
          ),
          {
            id: EventId.make("owned:event:task"),
            type: "subagent.updated",
            threadId,
            runId,
            nodeId: taskNodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: taskNodeId,
              threadId,
              runId,
              parentNodeId: rootNodeId,
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: ThreadId.make("owned:child-thread"),
              nativeTaskRef: null,
              prompt: "Delegated work",
              title: null,
              model: null,
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          },
          Fixture.turnItemUpdated({
            id: commandItemId,
            threadId,
            runId,
            nodeId: null,
            providerThreadId,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "running",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "command_execution",
            input: "sleep 1000",
          }),
        ],
      });

      yield* (yield* OrphanedRunRecords.OrphanedRunRecords).closeAtStartup;

      const status = yield* statusOf(threadId);
      assert.strictEqual(status.get(taskNodeId), "running");
      assert.strictEqual(status.get(commandItemId), "running");
      assert.strictEqual(status.get(fixture.toolNodeId), "interrupted");
      assert.strictEqual(status.get(providerTurnId), "interrupted");
    }),
  );

  it.effect("leaves an ended run's cards to the user and its unread steer to recovery", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const fixture = singleRunThread("answerable", "completed", now);
      const { threadId, runId, rootNodeId, providerTurnId, providerThreadId } = fixture;
      const steer = unreadSteer(fixture, "Also check the docs");
      const card = (name: string, ordinal: number) => ({
        id: TurnItemId.make(`answerable:item:${name}`),
        threadId,
        runId,
        nodeId: rootNodeId,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "waiting" as const,
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      });
      const link = card("link", 3);
      const feedback = card("feedback", 4);
      const handoff = card("handoff", 5);
      const secret = card("secret", 6);
      yield* sink.write({
        events: [
          ...fixture.events,
          ...steer.events,
          Fixture.turnItemUpdated({
            ...link,
            type: "link_request",
            reason: "Needs the build machine",
            linkStatus: "pending",
          }),
          Fixture.turnItemUpdated({
            ...feedback,
            type: "feedback_request",
            preview: {
              kind: "bug",
              subject: "Search",
              expected: "Results",
              actual: "None",
              workaround: "",
              trace: null,
            },
            feedbackStatus: "pending",
          }),
          Fixture.turnItemUpdated({
            ...handoff,
            type: "handoff_request",
            handoffStatus: "pending",
          }),
          Fixture.turnItemUpdated({
            ...secret,
            type: "secret_request",
            label: "Synthetic token",
            reason: "Only its run waits for this card",
            secretStatus: "pending",
          }),
        ],
      });

      yield* (yield* OrphanedRunRecords.OrphanedRunRecords).closeAtStartup;

      const status = yield* statusOf(threadId);
      assert.deepStrictEqual(
        {
          reasoning: status.get(fixture.itemId),
          secret: status.get(secret.id),
          steer: status.get(steer.itemId),
          link: status.get(link.id),
          feedback: status.get(feedback.id),
          handoff: status.get(handoff.id),
        },
        {
          reasoning: "interrupted",
          secret: "interrupted",
          steer: "pending",
          link: "waiting",
          feedback: "waiting",
          handoff: "waiting",
        },
      );
    }),
  );

  it.effect("skips deleted threads", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const fixture = singleRunThread("deleted", "completed", now);
      const [created, ...rest] = fixture.events;
      if (created?.type !== "thread.created") throw new Error("fixture starts with its thread");
      yield* sink.write({
        events: [{ ...created, payload: { ...created.payload, deletedAt: now } }, ...rest],
      });
      const before = yield* statusOf(fixture.threadId);

      yield* (yield* OrphanedRunRecords.OrphanedRunRecords).closeAtStartup;

      assert.deepStrictEqual(yield* statusOf(fixture.threadId), before);
    }),
  );
});

/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones cases written with service mocks before this rule */
describe("orphaned run records integration", () => {
  // The production runtime layer, so the startup recovery pass runs with
  // whatever hooks the server composes into it.
  const PlatformTestLayer = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    // Runtime text generators now take HttpClient from the entry point.
    FetchHttpClient.layer,
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      resolveLink: () => Effect.die("unused title link"),
    }),
  );
  const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-orphaned-run-records-",
  });
  const CheckpointStoreTestLayer = CheckpointStore.layer.pipe(
    Layer.provide(
      VcsDriverRegistry.layer.pipe(
        Layer.provide(VcsProcess.layer),
        Layer.provide(ServerConfigLayer),
        Layer.provide(PlatformTestLayer),
      ),
    ),
  );
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const providerInstance = {
    instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
    displayName: "Codex test",
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter: {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("startup recovery opens no provider session"),
    } as ProviderAdapterShape,
    textGeneration: {} as ProviderInstance["textGeneration"],
  } satisfies ProviderInstance;

  const TestLayer = Layer.mergeAll(
    RuntimeLayer.layer,
    RuntimeLayer.layerEventSink,
    ProjectStore.layer,
    ProjectionStore.layer,
    EffectOutbox.layer,
    ThreadCommandExecutor.layer,
    AuthSessions.layer,
  ).pipe(
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(CheckpointStoreTestLayer),
    Layer.provide(ServerConfigLayer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(ModelManifest.layerTest),
    Layer.provide(layerNoTaskFolders),
    Layer.provide(Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({})),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getCatalogSource: (id) => (id === instanceId ? providerInstance : undefined),
        getInstance: (id) => Effect.succeed(id === instanceId ? providerInstance : undefined),
        listInstances: Effect.succeed([providerInstance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(GitWorkflow.GitWorkflowService)({
        pruneWorktrees: () => Effect.void,
        createWorktree: () => Effect.succeed({} as never),
      }),
    ),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone })),
    Layer.provide(PlatformTestLayer),
  );

  const statusesOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const projection = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
        threadId,
      );
      const status = new Map<string, string>();
      for (const record of [
        ...projection.runs,
        ...projection.nodes,
        ...projection.providerTurns,
        ...projection.turnItems,
        ...projection.runtimeRequests,
      ]) {
        status.set(record.id, record.status);
      }
      return { projection, status };
    });

  it.layer(TestLayer)("startup recovery of records left open under ended runs", (it) => {
    it.effect(
      "closes them through the recovery command path, leaves open-by-design work alone, and repeats as a no-op",
      () =>
        Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const events = yield* EventStore.EventStoreV2;
          const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
          const now = yield* DateTime.now;
          const ended = Fixture.endedRunThread("startup-ended", now);
          const runless = Fixture.runlessSubagentThread("startup-runless", now);
          yield* sink.write({ events: [...ended.events, ...runless.events] });

          yield* recovery.reconcile("startup");

          const endedState = yield* statusesOf(ended.threadId);
          for (const id of [
            ...ended.orphaned.providerTurnIds,
            ...ended.orphaned.nodeIds,
            ...ended.orphaned.turnItemIds,
          ]) {
            assert.strictEqual(endedState.status.get(id), "interrupted", id);
          }
          const runlessState = yield* statusesOf(runless.threadId);
          for (const id of [...runless.orphaned.providerTurnIds, ...runless.orphaned.nodeIds]) {
            assert.strictEqual(runlessState.status.get(id), "interrupted", id);
          }
          const reasoning = endedState.projection.turnItems.find(
            (item) => item.id === ended.orphaned.turnItemIds[0],
          );
          assert.strictEqual(reasoning?.type === "reasoning" && reasoning.streaming, false);

          const [heldRunId] = ended.preserved.runIds;
          const heldRun = endedState.projection.runs.find((run) => run.id === heldRunId);
          assert.strictEqual(heldRun?.status, "queued");
          assert.strictEqual(heldRun?.queueHeld, true);
          const [todoNodeId, questionNodeId, heldRootNodeId] = ended.preserved.nodeIds;
          assert.strictEqual(endedState.status.get(todoNodeId!), "running");
          assert.strictEqual(endedState.status.get(questionNodeId!), "waiting");
          assert.strictEqual(endedState.status.get(heldRootNodeId!), "pending");
          const [todoItemId, questionItemId] = ended.preserved.turnItemIds;
          assert.strictEqual(endedState.status.get(todoItemId!), "running");
          assert.strictEqual(endedState.status.get(questionItemId!), "waiting");
          assert.strictEqual(
            endedState.status.get(ended.preserved.runtimeRequestIds[0]!),
            "pending",
          );

          // A later restart allocates a fresh command id, so only an empty candidate set keeps it quiet.
          const sequenceAfterFirstPass = yield* events.latestSequence();
          yield* TestClock.adjust("1 minute");
          yield* recovery.reconcile("startup");
          assert.strictEqual(yield* events.latestSequence(), sequenceAfterFirstPass);
        }),
    );

    it.effect("tells the user once about a steer the ended run never confirmed reading", () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const events = yield* EventStore.EventStoreV2;
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const fixture = singleRunThread("startup-steer", "completed", yield* DateTime.now);
        const steer = unreadSteer(fixture, "Also check the docs");
        yield* sink.write({ events: [...fixture.events, ...steer.events] });

        yield* recovery.reconcile("startup");
        yield* orchestrator.recoverDelegatedTasks;

        const { projection, status } = yield* statusesOf(fixture.threadId);
        assert.strictEqual(status.get(fixture.providerTurnId), "interrupted");
        assert.strictEqual(status.get(steer.itemId), "cancelled");
        const notices = projection.turnItems.flatMap((item) =>
          item.type === "system_notice" ? [item.message] : [],
        );
        assert.strictEqual(notices.length, 1);
        assert.include(notices[0], 'Resend it if needed: "Also check the docs"');
        assert.strictEqual(projection.runs.length, 1);

        const sequenceAfterFirstStart = yield* events.latestSequence();
        yield* TestClock.adjust("1 minute");
        yield* recovery.reconcile("startup");
        yield* orchestrator.recoverDelegatedTasks;
        assert.strictEqual(yield* events.latestSequence(), sequenceAfterFirstStart);
      }),
    );
  });
});
/* oxlint-enable t3code/no-mock-soup-in-tests */
