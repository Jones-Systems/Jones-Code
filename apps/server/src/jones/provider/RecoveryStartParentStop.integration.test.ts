/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProviderAdapterOpenSessionError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Worker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Recovery from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as Replay from "../../../testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as Goals from "../goals/continuity/GoalContinuity.ts";
import * as NativeStartAdmission from "../nativeCreation/NativeStartAdmission.ts";
import * as Control from "../orchestration/ControlAdmission.ts";
import * as Restart from "../orchestration/RestartPreparation.ts";
import { pruneEventLogLikeUpstream } from "../persistence/prunedEventLog.testkit.ts";
import * as Refusals from "../startRefusal/Store.ts";
import * as PreparedCheckout from "../workspaceLifecycle/PreparedStartCheckout.ts";
import * as RecoveryStartDenial from "./RecoveryStartDenial.ts";
import {
  admitsRestartContinuation,
  readRunsOutsideDelegatedStop,
} from "./RecoveryStartParentStop.ts";
import { StartAdmission } from "./StartAdmission.ts";
import * as UnattendedStartAdmission from "./UnattendedStartAdmission.ts";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const database = Sqlite.layerMemory;
const environment = Layer.succeed(Environment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(EnvironmentId.make("recovery-parent-stop")),
});
const checkout = PreparedCheckout.layer.pipe(
  Layer.provide(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provide(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "recovery-parent-stop-" }),
  ),
  Layer.provide(environment),
  Layer.provide(database),
  Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);
const StartFailureGate = Context.Reference<
  | {
      readonly boundary: "session-open" | "preflight";
      readonly entered: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    }
  | undefined
>("test/RecoveryStartParentStop/StartFailureGate", { defaultValue: () => undefined });
const RefuseChildInterruptRead = Context.Reference<boolean>(
  "test/RecoveryStartParentStop/RefuseChildInterruptRead",
  { defaultValue: () => false },
);
const openSession = vi.fn(
  ({ providerSessionId }: { readonly providerSessionId: ProviderSessionId }) =>
    Effect.gen(function* () {
      const gate = yield* StartFailureGate;
      if (gate?.boundary !== "session-open")
        return yield* Effect.die("A denied start must not reach the adapter.");
      yield* Deferred.succeed(gate.entered, undefined);
      yield* Deferred.await(gate.release);
      return yield* new ProviderAdapterOpenSessionError({
        driver,
        providerSessionId,
        cause: "The synthetic session could not open.",
      });
    }),
);
const PublicationGate = Context.Reference<
  | {
      readonly started: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    }
  | undefined
>("test/RecoveryStartParentStop/PublicationGate", { defaultValue: () => undefined });
const eventStoreLayer = Layer.effect(
  EventStore.EventStoreV2,
  Effect.map(EventStore.EventStoreV2, (store) =>
    EventStore.EventStoreV2.of({
      ...store,
      publishCommitted: (events) =>
        Effect.gen(function* () {
          const gate = yield* PublicationGate;
          if (gate !== undefined) {
            yield* Deferred.succeed(gate.started, undefined);
            yield* Deferred.await(gate.release);
          }
          yield* store.publishCommitted(events);
        }),
    }),
  ),
).pipe(Layer.provide(EventStore.layer));
class FixtureCwd extends Context.Service<FixtureCwd, string>()(
  "t3/jones/provider/RecoveryStartParentStop.integration.test/FixtureCwd",
) {}

const replay = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "recovery-parent-cwd-" }),
    );
    return Replay.layerWithRegistryAndServices(
      { name: "recovery-parent-stop", runtimePolicyOverride: { cwd } },
      Registry.layerFromAdapters([
        {
          instanceId: providerInstanceId,
          driver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession,
        },
      ]),
      {
        databaseLayer: database,
        eventStoreLayer,
        preparedStartCheckoutLayer: checkout,
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (threadId, fields, filter) =>
            Effect.gen(function* () {
              // The child's interrupt reads its open work first. The Stop's marker commits before
              // that read, so refusing it leaves only the marker.
              if (
                threadId === childId &&
                fields.length === 1 &&
                fields[0] === "turnItems" &&
                filter?.turnItemTypes?.includes("assistant_message") === true &&
                (yield* RefuseChildInterruptRead)
              )
                return yield* new Projections.ProjectionStoreReadError({ threadId });
              return yield* store.getThreadRecords(threadId, fields, filter);
            }),
          // The pre-session recovery read: upstream reads only the inherited background items.
          getInheritedBackgroundTurnItems: (input) =>
            Effect.gen(function* () {
              const gate = yield* StartFailureGate;
              if (gate?.boundary !== "preflight" || input.threadId !== childId)
                return yield* store.getInheritedBackgroundTurnItems(input);
              yield* Deferred.succeed(gate.entered, undefined);
              yield* Deferred.await(gate.release);
              return yield* new Projections.ProjectionStoreReadError({ threadId: input.threadId });
            }),
        }),
        runEffectWorker: false,
        continueThreadsAfterServerUpdate: true,
        useProductionThreadManagement: true,
      },
    ).pipe(Layer.provideMerge(Layer.succeed(FixtureCwd, cwd)));
  }),
).pipe(Layer.provide(NodeServices.layer));
const runtime = Layer.mergeAll(
  // The replay harness builds its own recovery service without unattended admission;
  // a fresh build keeps that memoized copy from standing in for this one.
  Layer.fresh(Recovery.layer),
  NativeStartAdmission.layer,
  RecoveryStartDenial.layer,
).pipe(
  Layer.provide(UnattendedStartAdmission.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      replay,
      layerIdAllocatorWithRandom,
      Layer.mergeAll(Receipts.layer, Refusals.layer, Control.layer).pipe(Layer.provide(database)),
      Layer.mock(Restart.RestartPreparation)({
        assertThreadOpen: () => Effect.void,
        releasedProviderThreads: () => Effect.succeed(new Set()),
      }),
      Layer.mock(Goals.GoalContinuity)({
        context: () => {
          throw new Error("Unexpected goal continuity context in unattended recovery.");
        },
        requirementFor: () =>
          Effect.succeed({ outcome: "absent", gate: { outcome: "clear", fenceRevision: "0" } }),
      }),
      environment,
      NodeServices.layer,
    ),
  ),
  Layer.provide(checkout),
);

const ancestorId = ThreadId.make("thread:recovery-root");
const parentId = ThreadId.make("thread:recovery-parent");
const childId = ThreadId.make("thread:recovery-child");
const otherId = ThreadId.make("thread:independent-sender");
const taskId = NodeId.make("node:recovery-task");
const originalTaskId = NodeId.make("node:original-task");
const eventId = (name: string) => EventId.make(`event:recovery-parent-stop:${name}`);
const time = Date.parse("2026-11-19T12:00:00Z");

const fixture = Effect.fnUntraced(function* (
  source: "delegated" | "independent" | "ambiguous" | "wrong-child",
  queued: boolean,
  stopHasEvent: boolean,
  useAncestor = false,
  childBirthAfterStop = false,
) {
  yield* TestClock.setTime(time);
  const now = yield* DateTime.now;
  const sink = yield* EventSink.EventSinkV2;
  const cwd = yield* FixtureCwd;
  const projectId = ProjectId.make("project:recovery-parent-stop");
  const sql = yield* SqlClient.SqlClient;
  const timestamp = DateTime.formatIso(now);
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
    VALUES(${projectId},'Recovery fixture',${cwd},'[]',${timestamp},${timestamp})`;
  const modelSelection = { instanceId: providerInstanceId, model: "test" };
  const actor = { createdBy: "agent", creationSource: "mcp" } as const;
  const stopThreadId = useAncestor ? ancestorId : parentId;
  const parent: OrchestrationV2AppThread = {
    ...actor,
    id: parentId,
    projectId,
    title: "Parent",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: useAncestor ? ancestorId : null,
      relationshipToParent: useAncestor ? "subagent" : null,
      rootThreadId: stopThreadId,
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
  const provider: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider:recovery-child"),
    appThreadId: childId,
    ownerNodeId: null,
    providerInstanceId,
    providerSessionId: ProviderSessionId.make("session:recovery-child"),
    driver,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const child: OrchestrationV2AppThread = {
    ...parent,
    id: childId,
    title: "Child",
    activeProviderThreadId: provider.id,
    lineage: {
      parentThreadId: parentId,
      relationshipToParent: "subagent",
      rootThreadId: stopThreadId,
    },
    forkedFrom: { type: "node", nodeId: originalTaskId },
  };
  const run: OrchestrationV2Run = {
    id: RunId.make("run:recovery-child"),
    threadId: childId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: provider.id,
    userMessageId: MessageId.make("message:recovery-child"),
    rootNodeId: NodeId.make("node:recovery-child"),
    activeAttemptId: RunAttemptId.make("attempt:recovery-child"),
    status: "starting",
    queuePosition: null,
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
    ...(source === "delegated" || source === "wrong-child" ? { delegatedTaskId: taskId } : {}),
  };
  const attempt: OrchestrationV2RunAttempt = {
    id: run.activeAttemptId!,
    runId: run.id,
    attemptOrdinal: 1,
    rootNodeId: run.rootNodeId!,
    providerInstanceId,
    providerThreadId: provider.id,
    providerTurnId: null,
    reason: "initial",
    status: "pending",
    startedAt: null,
    completedAt: null,
  };
  const root: OrchestrationV2ExecutionNode = {
    id: attempt.rootNodeId,
    threadId: childId,
    runId: run.id,
    parentNodeId: null,
    rootNodeId: attempt.rootNodeId,
    kind: "root_turn",
    status: "pending",
    countsForRun: true,
    providerThreadId: provider.id,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: CheckpointScopeId.make("scope:recovery-child"),
    startedAt: null,
    completedAt: null,
  };
  const owner: OrchestrationV2Run = {
    ...run,
    id: RunId.make("run:recovery-parent"),
    threadId: parentId,
    userMessageId: MessageId.make("message:recovery-parent"),
    providerThreadId: null,
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    startedAt: now,
    completedAt: now,
    delegatedTaskId: undefined,
  };
  const task: OrchestrationV2Subagent = {
    id: taskId,
    threadId: parentId,
    childThreadId: source === "wrong-child" ? otherId : childId,
    runId: owner.id,
    parentNodeId: NodeId.make("node:recovery-parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver,
    providerInstanceId,
    providerThreadId: null,
    nativeTaskRef: null,
    prompt: "Continue the delegated work",
    title: null,
    model: modelSelection.model,
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    completionDelivery: { state: "disposed", observedByRunId: null },
  };
  const ancestorEvent = { threadId: ancestorId, occurredAt: now, providerInstanceId };
  const ancestorRunId = RunId.make("run:recovery-root");
  const parentEvent = { threadId: parentId, occurredAt: now, providerInstanceId };
  const childEvent = { threadId: childId, occurredAt: now, providerInstanceId };
  const childBirthEvents = [
    { ...childEvent, id: eventId("child"), type: "thread.created", payload: child },
    { ...childEvent, id: eventId("provider"), type: "provider-thread.updated", payload: provider },
  ] as const;
  yield* sink.write({
    events: [
      ...(useAncestor
        ? [
            {
              ...ancestorEvent,
              id: eventId("ancestor"),
              type: "thread.created" as const,
              payload: {
                ...parent,
                id: ancestorId,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: ancestorId,
                },
              },
            },
            {
              ...ancestorEvent,
              id: eventId("ancestor-run"),
              type: "run.created" as const,
              payload: {
                ...owner,
                id: ancestorRunId,
                threadId: ancestorId,
                userMessageId: MessageId.make("message:recovery-root"),
              },
            },
          ]
        : []),
      { ...parentEvent, id: eventId("parent"), type: "thread.created", payload: parent },
      ...(useAncestor
        ? [
            {
              ...ancestorEvent,
              id: eventId("ancestor-task"),
              type: "subagent.updated" as const,
              payload: {
                ...task,
                id: NodeId.make("node:recovery-root-task"),
                threadId: ancestorId,
                childThreadId: parentId,
                runId: ancestorRunId,
                parentNodeId: NodeId.make("node:recovery-root"),
                status: "completed" as const,
                result: "Parent delegation finished",
                completedAt: now,
              },
            },
          ]
        : []),
      { ...parentEvent, id: eventId("owner"), type: "run.created", payload: owner },
      ...(stopHasEvent
        ? [
            {
              ...parentEvent,
              id: eventId("parent-queue"),
              type: "run.created" as const,
              payload: {
                ...owner,
                id: RunId.make("run:parent-queued"),
                ordinal: 2,
                status: "queued" as const,
                queuePosition: 1,
                startedAt: null,
                completedAt: null,
              },
            },
          ]
        : []),
      {
        ...parentEvent,
        id: eventId("original-task"),
        type: "subagent.updated",
        payload: {
          ...task,
          id: originalTaskId,
          childThreadId: childId,
          status: "completed",
          result: "Original task finished",
          completedAt: now,
        },
      },
      ...(childBirthAfterStop ? [] : childBirthEvents),
    ],
  });
  const message: OrchestrationV2ConversationMessage = {
    ...actor,
    ...(source === "ambiguous"
      ? {}
      : { senderThreadId: source === "independent" ? otherId : childId }),
    id: run.userMessageId,
    threadId: childId,
    runId: run.id,
    nodeId: run.rootNodeId,
    role: "user",
    text: "Continue after the restart",
    attachments: [],
    streaming: false,
    createdAt: now,
    updatedAt: now,
  };
  const commandId = CommandId.make("command:recovery-child:send");
  const startCommandId = queued ? CommandId.make("command:recovery-child:promote") : commandId;
  const originalId = `effect:${startCommandId}:provider-turn.start:${run.id}`;
  const original = {
    id: originalId,
    commandId: startCommandId,
    threadId: childId,
    request: { type: "provider-turn.start", runId: run.id },
  } satisfies Outbox.PendingOrchestrationEffectV2;
  const runEvent = { ...childEvent, runId: run.id };
  const send = Effect.gen(function* () {
    if (childBirthAfterStop)
      yield* sink.commitCommand({
        commandId: CommandId.make("command:recovery-child:delegate"),
        commandType: "delegated_task.request",
        threadId: parentId,
        acceptedAt: now,
        events: childBirthEvents,
        effects: [],
      });
    yield* sink.write({
      events: [
        { ...parentEvent, id: eventId("follow-up-task"), type: "subagent.updated", payload: task },
      ],
    });
    yield* sink.commitCommand({
      commandId,
      commandType: "message.dispatch",
      threadId: childId,
      acceptedAt: now,
      events: [
        {
          ...runEvent,
          id: eventId("start"),
          type: "run.created",
          payload: queued ? { ...run, status: "queued", queuePosition: 1 } : run,
        },
        { ...runEvent, id: eventId("attempt"), type: "run-attempt.created", payload: attempt },
        { ...runEvent, id: eventId("root"), type: "node.updated", payload: root },
        {
          ...runEvent,
          id: eventId("scope"),
          type: "checkpoint-scope.created",
          payload: {
            id: root.checkpointScopeId!,
            threadId: childId,
            runId: run.id,
            nodeId: root.id,
            parentScopeId: null,
            providerThreadId: provider.id,
            kind: "root_run",
            ordinalWithinParent: 1,
            advancesAppRunCount: true,
            cwd,
            createdAt: now,
          },
        },
        { ...runEvent, id: eventId("input"), type: "message.updated", payload: message },
      ],
      effects: queued ? [] : [original],
    });
  });
  const promote = sink.writeWithEffects({
    commandId: startCommandId,
    queuePromotion: { commandId: startCommandId, threadId: childId, runId: run.id },
    events: [
      {
        ...runEvent,
        id: eventId("promotion-input"),
        type: "turn-item.updated",
        payload: {
          ...actor,
          id: TurnItemId.make("item:recovery-child"),
          threadId: childId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: provider.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: message.id,
          text: message.text,
          attachments: message.attachments,
          inputIntent: "queued_turn",
        },
      },
      { ...runEvent, id: eventId("promotion"), type: "run.updated", payload: run },
    ],
    effects: [original],
  });
  const stopCommandId = CommandId.make("command:recovery-parent:stop");
  const stopEffectId = `effect:${stopCommandId}:delegated-tasks.stop`;
  const stopWorkerId = "parked-parent-stop";
  const outbox = yield* Outbox.EffectOutboxV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const recordStop = Effect.gen(function* () {
    // A repeated idle parent Stop can enqueue the fan-out with no new parent event.
    const stopped = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: stopThreadId,
    });
    assert.equal(stopped.storedEvents.length > 0, stopHasEvent);
  });
  const parkStop = Effect.gen(function* () {
    const parked = yield* outbox.claimNext({ workerId: stopWorkerId, lane: "control" });
    assert.deepInclude(Option.getOrThrow(parked), { id: stopEffectId, status: "running" });
  });
  return {
    run,
    attempt,
    provider,
    send,
    promote,
    recordStop,
    parkStop,
    stopEffectId,
    stopCommandId,
    stopWorkerId,
    originalId,
  };
});

const updateChildTitle = Effect.fnUntraced(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* Projections.ProjectionStoreV2;
  const child = (yield* projections.getThread(childId))!;
  return yield* sink.write({
    events: [
      {
        id: eventId("child-title"),
        threadId: childId,
        type: "thread.metadata-updated",
        occurredAt: yield* DateTime.now,
        payload: { ...child, title: "Updated child title" },
      },
    ],
  });
});

it.effect.each([
  { name: "an unreadable retired integration effect", evidence: "foreign", settles: true },
  { name: "an unreadable restart for another run", evidence: "other-run", settles: true },
  { name: "an unreadable restart for this run", evidence: "same-run", settles: false },
  { name: "an unattributable restart", evidence: "unknown-run", settles: false },
  { name: "a missing reconciliation receipt", evidence: "missing-receipt", settles: false },
  { name: "a pruned reconciliation event", evidence: "pruned-receipt-events", settles: false },
] as const)("keeps claims live with $name", ({ evidence, settles }) =>
  Effect.gen(function* () {
    const f = yield* fixture("delegated", false, false);
    const outbox = yield* Outbox.EffectOutboxV2;
    const projections = yield* Projections.ProjectionStoreV2;
    const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
    const recoveryStartDenial = yield* RecoveryStartDenial.RecoveryStartDenial;
    const receipts = yield* Receipts.CommandReceiptStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* f.send;
    yield* TestClock.setTime(time + 1);
    assert.equal((yield* recovery.reconcile("startup")).terminalizedRuns, 0);
    const replacement = (yield* outbox.listByThreadId(childId)).find(
      (row) => row.status === "pending",
    )!;
    const receiptId = CommandId.make(
      replacement.id.slice(`effect:restart-resend:${f.run.id}:`.length),
    );
    const receipt = Option.getOrThrow(yield* receipts.getByCommandId(receiptId));
    const retiredId = "effect:retained-unreadable";
    const retiredRow = sql`SELECT * FROM orchestration_v2_effect_outbox WHERE effect_id = ${retiredId}`;
    if (evidence === "missing-receipt") {
      yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id = ${receiptId}`;
    } else if (evidence === "pruned-receipt-events") {
      yield* updateChildTitle();
      assert.include(
        yield* pruneEventLogLikeUpstream(receipt.resultSequence),
        receipt.resultSequence,
      );
      assert.deepEqual(Option.getOrThrow(yield* receipts.getByCommandId(receiptId)), receipt);
    } else {
      const effectType =
        evidence === "foreign" ? "fixture.retired-integration" : "provider-turn.restart";
      const payload = {
        type: effectType,
        ...(evidence === "other-run" ? { runId: "run:retired" } : {}),
        ...(evidence === "same-run" ? { runId: f.run.id } : {}),
      };
      yield* sql`INSERT INTO orchestration_v2_effect_outbox
        (effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
         available_at, created_at, updated_at, completed_at)
        SELECT ${retiredId}, ${CommandId.make("command:retained-unreadable")}, thread_id,
          ${effectType}, ${evidence === "unknown-run" ? "{" : JSON.stringify(payload)},
          'cancelled', 0, available_at, created_at, updated_at, completed_at
        FROM orchestration_v2_effect_outbox WHERE effect_id = ${f.originalId}`;
    }
    const retiredBefore = yield* retiredRow;
    yield* f.recordStop;
    yield* f.parkStop;
    yield* TestClock.setTime(time + 2);
    const job = {
      id: "effect:ordinary-cleanup",
      commandId: CommandId.make("command:ordinary-cleanup"),
      threadId: childId,
      request: { type: "terminal.cleanup" },
    } satisfies Outbox.PendingOrchestrationEffectV2;
    yield* outbox.enqueue([job]);
    const workerId = "lineage-test";
    const poll = outbox.claimNext({ workerId, recoveryStartDenial }).pipe(Effect.result);
    const first = yield* poll;
    const second = yield* poll;
    const child = yield* projections.getThreadProjection(childId);
    assert.deepEqual(
      {
        claims: [first, second].map((entry) =>
          Result.isSuccess(entry)
            ? Option.getOrUndefined(entry.success)?.id
            : entry.failure.operation,
        ),
        replacement: Option.getOrThrow(yield* outbox.get(replacement.id)).status,
        job: Option.getOrThrow(yield* outbox.get(job.id)).status,
        run: child.runs.find(({ id }) => id === f.run.id)?.status,
        attempt: child.attempts.find(({ id }) => id === f.attempt.id)?.status,
        root: child.nodes.find(({ id }) => id === f.run.rootNodeId)?.status,
        notices: child.turnItems.filter((item) => item.title === "Recovered turn did not start")
          .length,
      },
      {
        claims: [job.id, undefined],
        replacement: "failed",
        job: "running",
        run: settles ? "failed" : "starting",
        attempt: settles ? "failed" : "pending",
        root: settles ? "failed" : "pending",
        notices: settles ? 1 : 0,
      },
    );
    assert.deepInclude(Option.getOrThrow(yield* outbox.get(replacement.id)), {
      attemptCount: 0,
      leaseOwner: null,
    });
    assert.isEmpty(child.providerTurns);
    assert.deepEqual(yield* retiredRow, retiredBefore);
    assert.isTrue(yield* outbox.succeed({ effectId: job.id, workerId }));
  }).pipe(Effect.provide(runtime)),
);

it.effect.each(["ordinary", "empty"] as const)(
  "returns a %s claim during deferred event publication",
  (kind) =>
    Effect.gen(function* () {
      yield* fixture("delegated", false, false);
      const outbox = yield* Outbox.EffectOutboxV2;
      const recoveryStartDenial = yield* RecoveryStartDenial.RecoveryStartDenial;
      const gate = { started: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
      const jobId = "effect:publication-test-cleanup";
      if (kind === "ordinary")
        yield* outbox.enqueue([
          {
            id: jobId,
            commandId: CommandId.make("command:publication-test-cleanup"),
            threadId: parentId,
            request: { type: "terminal.cleanup" },
          },
        ]);
      const publication = yield* updateChildTitle().pipe(
        Effect.provideService(PublicationGate, gate),
        Effect.forkChild({ startImmediately: true }),
      );
      const done = yield* Deferred.make<string | undefined>();
      const { observed, claim } = yield* Effect.gen(function* () {
        yield* Deferred.await(gate.started);
        const claim = yield* outbox
          .claimNext({ workerId: "publication-test", recoveryStartDenial })
          .pipe(
            Effect.map((row) => Option.getOrUndefined(row)?.id),
            Effect.tap((id) => Deferred.succeed(done, id)),
            Effect.forkChild,
          );
        const withinPublication = yield* Deferred.await(done).pipe(
          Effect.timeoutOption("1 second"),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("1 second");
        return { observed: yield* Fiber.join(withinPublication), claim };
      }).pipe(Effect.ensuring(Deferred.succeed(gate.release, undefined)));
      yield* Fiber.join(publication);
      const expected = kind === "ordinary" ? jobId : undefined;
      assert.equal(yield* Fiber.join(claim), expected);
      assert.deepEqual(observed, Option.some(expected));
    }).pipe(Effect.provide(runtime)),
);

const recoveryFailureScenarios = [
  "before executor entry",
  "before attempt capture",
  "while settling",
  "after an ancestor Stop",
] as const;

it.effect.each(recoveryFailureScenarios)(
  "settles a one-claim recovery failure %s without running the start again",
  (failure) =>
    Effect.gen(function* () {
      const f = yield* fixture("delegated", false, false);
      const outbox = yield* Outbox.EffectOutboxV2;
      const projections = yield* Projections.ProjectionStoreV2;
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      const denial = yield* RecoveryStartDenial.RecoveryStartDenial;
      const sql = yield* SqlClient.SqlClient;
      yield* f.send;
      yield* TestClock.setTime(time + 1);
      assert.equal((yield* recovery.reconcile("startup")).terminalizedRuns, 0);
      const replacement = (yield* outbox.listByThreadId(childId)).find(
        (row) => row.status === "pending",
      )!;
      assert.isDefined(replacement);
      const opensBefore = openSession.mock.calls.length;
      let executions = 0;
      const entered = yield* Deferred.make<void>();
      const failStart = yield* Deferred.make<void>();
      const executor = Worker.OrchestrationEffectExecutorV2.of({
        execute: (effect, options) =>
          Effect.gen(function* () {
            assert.equal(effect.id, replacement.id);
            assert.isFalse(options?.willRetry);
            executions++;
            if (failure === "after an ancestor Stop") {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(failStart);
            }
            return yield* new Worker.OrchestrationEffectExecutionError({
              effectId: effect.id,
              effectType: effect.request.type,
              cause: "The fixture failed before capturing the attempt.",
            });
          }),
      });
      const workerOutbox = {
        ...outbox,
        ...(failure === "before executor entry"
          ? {
              startDispatch: {
                hasWitness: () => false,
                begin: () =>
                  Effect.fail(
                    new Outbox.EffectOutboxError({
                      operation: "begin-start-dispatch",
                      effectId: replacement.id,
                      cause: "The fixture could not read the claim.",
                    }),
                  ),
              },
            }
          : {}),
      };

      yield* Effect.gen(function* () {
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        if (failure === "while settling") {
          yield* sql`CREATE TEMP TRIGGER reject_recovery_failure
              BEFORE UPDATE OF status ON orchestration_v2_projection_runs WHEN NEW.status = 'failed'
              BEGIN SELECT RAISE(ABORT, 'fixture could not persist the run failure'); END`;
        }

        if (failure === "after an ancestor Stop") {
          const start = yield* worker.runOnce().pipe(Effect.exit, Effect.forkChild);
          yield* Deferred.await(entered);
          yield* f.recordStop;
          yield* f.parkStop;
          yield* Deferred.succeed(failStart, undefined);
          yield* Fiber.join(start);
          assert.deepInclude(Option.getOrThrow(yield* outbox.get(replacement.id)), {
            status: "pending",
            attemptCount: 1,
          });
          assert.isTrue(
            yield* outbox.fail({
              effectId: f.stopEffectId,
              workerId: f.stopWorkerId,
              error: "The fixture blocked fan-out.",
            }),
          );
          yield* TestClock.setTime(time + 60_000);
          assert.isFalse(yield* worker.runOnce());
        } else {
          yield* Effect.exit(worker.runOnce());
        }

        if (failure === "while settling") {
          assert.deepInclude(Option.getOrThrow(yield* outbox.get(replacement.id)), {
            status: "pending",
            attemptCount: 1,
            leaseOwner: null,
          });
          assert.equal((yield* projections.getRun(childId, f.run.id))?.status, "starting");
          yield* TestClock.setTime(time + 60_000);
          assert.isFalse(yield* worker.runOnce());
          assert.isFalse(yield* worker.runOnce());
          assert.equal(Option.getOrThrow(yield* outbox.get(replacement.id)).status, "pending");
          yield* sql`DROP TRIGGER reject_recovery_failure`;
          yield* TestClock.setTime(time + 120_000);
          assert.isFalse(yield* worker.runOnce());
        }
        const child = yield* projections.getThreadProjection(childId);
        assert.equal(child.runs.find((run) => run.id === f.run.id)?.status, "failed");
        const attempt = child.attempts.find((attempt) => attempt.id === f.attempt.id)!;
        assert.equal(attempt.status, "failed");
        assert.isNull(attempt.providerSettlement ?? null);
        assert.equal(child.nodes.find((node) => node.id === f.run.rootNodeId)?.status, "failed");
        assert.isEmpty(child.providerTurns);
        assert.deepInclude(Option.getOrThrow(yield* outbox.get(replacement.id)), {
          status: "failed",
          attemptCount: 1,
          leaseOwner: null,
        });
        assert.isFalse(yield* worker.runOnce());
      }).pipe(
        Effect.provide(
          Worker.layerWithOptions({ workerId: "recovered-start-failure-test" }).pipe(
            Layer.provide(Layer.succeed(Worker.OrchestrationEffectExecutorV2, executor)),
            Layer.provide(Layer.succeed(Outbox.EffectOutboxV2, workerOutbox)),
            Layer.provide(Layer.succeed(RecoveryStartDenial.RecoveryStartDenial, denial)),
          ),
        ),
      );
      assert.equal(executions, failure === "before executor entry" ? 0 : 1);
      assert.equal(openSession.mock.calls.length, opensBefore);
      yield* recovery.reconcile("startup");
      assert.lengthOf(
        (yield* outbox.listByThreadId(childId)).filter((row) =>
          row.id.startsWith("effect:restart-resend:"),
        ),
        1,
      );
    }).pipe(Effect.provide(runtime)),
);

it.effect.each([
  { name: "Stop before claim", source: "delegated", stop: "before claim", attempts: 0, sends: 0 },
  {
    name: "a failed Stop fan-out and an interrupted denial write",
    source: "delegated",
    stop: "failed fan-out",
    attempts: 0,
    sends: 0,
  },
  {
    name: "a previously leased replacement",
    source: "delegated",
    stop: "after prior lease",
    attempts: 1,
    sends: 0,
  },
  { name: "Stop after capture", source: "delegated", stop: "after capture", attempts: 1, sends: 0 },
  {
    name: "Stop while opening the session",
    source: "delegated",
    stop: "during open",
    attempts: 1,
    sends: 0,
  },
  {
    name: "Stop during the pre-session recovery read",
    source: "delegated",
    stop: "during preflight",
    attempts: 1,
    sends: 0,
  },
  {
    name: "a marker-only child Stop during deferred settlement",
    source: "delegated",
    stop: "during preflight",
    markerOnlyStop: "after failure",
    attempts: 1,
    sends: 0,
  },
  {
    name: "a marker-only child Stop before start failure",
    source: "delegated",
    stop: "during preflight",
    markerOnlyStop: "before failure",
    attempts: 1,
    sends: 0,
  },
  {
    name: "a second startup during deferred settlement",
    source: "delegated",
    stop: "during open",
    restartDuringSettlement: true,
    attempts: 1,
    sends: 0,
  },
  {
    name: "root Stop before claim on a grandchild",
    source: "delegated",
    stop: "before claim",
    useAncestor: true,
    attempts: 0,
    sends: 0,
  },
  {
    name: "root Stop after capture on a grandchild",
    source: "delegated",
    stop: "after capture",
    useAncestor: true,
    attempts: 1,
    sends: 0,
  },
  {
    name: "a newer grandchild send after root Stop",
    source: "delegated",
    stop: "before send",
    useAncestor: true,
    attempts: 1,
    sends: 1,
  },
  { name: "ordinary recovery", source: "delegated", stop: "none", attempts: 1, sends: 1 },
  { name: "a newer send", source: "delegated", stop: "before send", attempts: 1, sends: 1 },
  {
    name: "an independent sender",
    source: "independent",
    stop: "before claim",
    attempts: 1,
    sends: 1,
  },
  {
    name: "an ambiguous old sender",
    source: "ambiguous",
    stop: "before claim",
    attempts: 0,
    sends: 0,
  },
  {
    name: "a task for a different child",
    source: "wrong-child",
    stop: "none",
    attempts: 0,
    sends: 0,
  },
  {
    name: "an old send promoted after Stop",
    source: "delegated",
    stop: "before promotion",
    attempts: 0,
    sends: 0,
  },
  {
    name: "a queue admission after a recorded Stop event",
    source: "delegated",
    stop: "before queued send",
    attempts: 1,
    sends: 1,
  },
  {
    name: "a queue admission after an eventless root Stop",
    source: "delegated",
    stop: "before queued send",
    eventlessStop: true,
    useAncestor: true,
    attempts: 1,
    sends: 1,
  },
  {
    name: "a retained Stop cursor below the prune watermark",
    source: "delegated",
    stop: "before queued send",
    eventlessStop: true,
    useAncestor: true,
    pruneCursor: true,
    attempts: 1,
    sends: 1,
  },
] as const)("gates a recovered start for $name", (scenario) =>
  Effect.gen(function* () {
    const { source, stop, attempts, sends } = scenario;
    const stopDuringStart = stop === "during open" || stop === "during preflight";
    const stopAfterClaim = stop === "after capture" || stopDuringStart;
    const queued = stop === "before promotion" || stop === "before queued send";
    const f = yield* fixture(
      source,
      queued,
      stop === "before queued send" && !("eventlessStop" in scenario),
      "useAncestor" in scenario,
    );
    const outbox = yield* Outbox.EffectOutboxV2;
    const projections = yield* Projections.ProjectionStoreV2;
    const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
    const recoveryStartDenial = yield* RecoveryStartDenial.RecoveryStartDenial;
    const admission = yield* StartAdmission;
    const realExecutor = yield* Worker.OrchestrationEffectExecutorV2;
    const realWorker = yield* Worker.OrchestrationEffectWorkerV2;
    const markerOnlyStop = "markerOnlyStop" in scenario ? scenario.markerOnlyStop : undefined;
    const commitMarkerOnlyStop = Effect.gen(function* () {
      const claim = Option.getOrThrow(yield* outbox.get(f.stopEffectId));
      assert.isTrue(
        yield* outbox.retry({
          effectId: claim.id,
          workerId: f.stopWorkerId,
          claim,
          delayMs: 0,
          error: "Release Stop fan-out",
        }),
      );
      assert.isTrue(
        yield* realWorker
          .runUrgentOnce()
          .pipe(Effect.provideService(RefuseChildInterruptRead, true)),
      );
      assert.equal(Option.getOrThrow(yield* outbox.get(f.stopEffectId)).status, "succeeded");
      assert.isTrue(yield* projections.hasRunInterruptRequest(childId, f.run.id));
      assert.equal((yield* projections.getRun(childId, f.run.id))?.status, "starting");
      assert.isFalse(
        (yield* outbox.listByThreadId(childId)).some(
          (effect) => effect.request.type === "provider-turn.interrupt",
        ),
      );
    });
    const captured = yield* Deferred.make<void>();
    const beforeNative = yield* Deferred.make<void>();
    const opensBefore = openSession.mock.calls.length;
    let nativeSends = 0;
    if (stop === "before send" || stop === "before queued send") yield* f.recordStop;
    yield* f.send;
    if ("pruneCursor" in scenario) {
      const receipts = yield* Receipts.CommandReceiptStoreV2;
      const { resultSequence: cursor } = Option.getOrThrow(
        yield* receipts.getByCommandId(f.stopCommandId),
      );
      const sql = yield* SqlClient.SqlClient;
      const [birth] = yield* sql<{ sequence: number }>`
        SELECT sequence FROM orchestration_events WHERE event_id = ${eventId("start")}
      `;
      assert.isAbove(birth!.sequence - 1, cursor);
      yield* pruneEventLogLikeUpstream(birth!.sequence - 1);
      assert.lengthOf(yield* sql`SELECT 1 FROM orchestration_events WHERE sequence = ${cursor}`, 1);
    }
    if (stop === "before promotion") yield* f.recordStop;
    if (queued) yield* f.promote;
    yield* TestClock.setTime(time + 1);
    assert.equal((yield* recovery.reconcile("startup")).terminalizedRuns, 0);
    const recoveryRows = yield* outbox.listByThreadId(childId);
    const replacement = recoveryRows.find((row) => row.status === "pending");
    assert.isDefined(replacement);
    assert.deepInclude(
      recoveryRows.find((row) => row.id === f.originalId),
      {
        status: "cancelled",
        attemptCount: 0,
      },
    );
    if (stop === "after prior lease") {
      const workerId = "prior-lease";
      const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
      assert.equal(claim.id, replacement!.id);
      assert.isTrue(
        yield* outbox.retry({ effectId: claim.id, workerId, claim, error: "fixture", delayMs: 0 }),
      );
    }
    if (stop === "before claim" || stop === "failed fan-out" || stop === "after prior lease")
      yield* f.recordStop;
    if (stop !== "none" && !stopAfterClaim) yield* f.parkStop;
    if (stop === "failed fan-out")
      assert.isTrue(
        yield* outbox.fail({
          effectId: f.stopEffectId,
          workerId: f.stopWorkerId,
          error: "The fixture blocked fan-out.",
        }),
      );
    const executor = Layer.succeed(Worker.OrchestrationEffectExecutorV2, {
      execute: (effect, options) =>
        Effect.gen(function* () {
          assert.equal(effect.id, replacement!.id);
          const token = yield* admission.capture({
            threadId: childId,
            run: f.run,
            attemptId: f.attempt.id,
            providerThread: f.provider,
          });
          if (stopDuringStart) {
            return yield* realExecutor.execute(effect, options).pipe(
              Effect.provideService(StartFailureGate, {
                boundary: stop === "during open" ? "session-open" : "preflight",
                entered: captured,
                release: beforeNative,
              }),
            );
          }
          if (stop === "after capture") {
            yield* Deferred.succeed(captured, undefined);
            yield* Deferred.await(beforeNative);
            const refusal = yield* token.revalidate.pipe(Effect.flip);
            assert.include(refusal.message, "no longer has current execution authority");
            return yield* realExecutor.execute(effect, options);
          }
          yield* token.revalidate;
          nativeSends++;
        }).pipe(
          Effect.mapError(
            (cause) =>
              new Worker.OrchestrationEffectExecutionError({
                effectType: effect.request.type,
                effectId: effect.id,
                cause,
              }),
          ),
        ),
    });
    yield* Effect.gen(function* () {
      const worker = yield* Worker.OrchestrationEffectWorkerV2;
      if (stop === "failed fan-out") {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const sequence = yield* sink.latestSequence({ threadId: childId });
        yield* sql`CREATE TEMP TRIGGER reject_recovery_denial
          BEFORE UPDATE OF status ON orchestration_v2_projection_runs WHEN NEW.status = 'failed'
          BEGIN SELECT RAISE(ABORT, 'fixture could not persist run denial'); END`;
        assert.equal((yield* Effect.exit(worker.runOnce()))._tag, "Failure");
        assert.deepInclude(Option.getOrThrow(yield* outbox.get(replacement!.id)), {
          status: "pending",
          attemptCount: 0,
          completedAt: null,
        });
        assert.equal((yield* projections.getRun(childId, f.run.id))?.status, "starting");
        assert.equal(yield* sink.latestSequence({ threadId: childId }), sequence);
        yield* sql`DROP TRIGGER reject_recovery_denial`;
      }
      if (stopAfterClaim) {
        const dispatch = yield* worker.runOnce().pipe(Effect.forkChild);
        yield* Effect.raceFirst(
          Deferred.await(captured),
          Fiber.join(dispatch).pipe(
            Effect.andThen(Effect.die("The worker settled before reaching start admission.")),
          ),
        );
        assert.deepInclude(Option.getOrThrow(yield* outbox.get(replacement!.id)), {
          status: "running",
          attemptCount: 1,
        });
        yield* f.recordStop;
        yield* f.parkStop;
        if (markerOnlyStop === "before failure") yield* commitMarkerOnlyStop;
        yield* Deferred.succeed(beforeNative, undefined);
        assert.isTrue(yield* Fiber.join(dispatch));
        if (markerOnlyStop !== "before failure") {
          assert.deepInclude(Option.getOrThrow(yield* outbox.get(replacement!.id)), {
            status: "pending",
            attemptCount: 1,
          });
          assert.equal((yield* projections.getRun(childId, f.run.id))?.status, "starting");
        }
        if (markerOnlyStop === "after failure") yield* commitMarkerOnlyStop;
        if ("restartDuringSettlement" in scenario) {
          yield* TestClock.setTime(time + 2);
          yield* recovery.reconcile("startup");
          assert.deepInclude(Option.getOrThrow(yield* outbox.get(replacement!.id)), {
            status: "pending",
            attemptCount: 1,
          });
          assert.equal((yield* projections.getRun(childId, f.run.id))?.status, "starting");
          assert.equal((yield* outbox.listByThreadId(childId)).length, recoveryRows.length);
          yield* f.parkStop;
        }
        if (markerOnlyStop === undefined)
          assert.isTrue(
            yield* outbox.fail({
              effectId: f.stopEffectId,
              workerId: f.stopWorkerId,
              error: "The fixture blocked fan-out after start capture.",
            }),
          );
      } else {
        assert.equal(yield* worker.runOnce(), sends > 0);
      }
      yield* TestClock.setTime(time + 60_000);
      assert.isFalse(yield* worker.runOnce());
    }).pipe(
      Effect.provide(
        Worker.layerWithOptions({ workerId: "recovered-start-test" }).pipe(
          Layer.provide(executor),
          Layer.provide(
            Layer.succeed(RecoveryStartDenial.RecoveryStartDenial, recoveryStartDenial),
          ),
        ),
      ),
    );
    assert.deepInclude(Option.getOrThrow(yield* outbox.get(replacement!.id)), {
      status: sends > 0 ? "succeeded" : "failed",
      attemptCount: attempts,
      leaseOwner: null,
    });
    assert.equal(openSession.mock.calls.length, opensBefore + (stop === "during open" ? 1 : 0));
    assert.equal(nativeSends, sends);
    const fanOutStatus =
      markerOnlyStop !== undefined
        ? "succeeded"
        : stop === "failed fan-out" || stopAfterClaim
          ? "failed"
          : "running";
    if (stop !== "none") {
      assert.equal(Option.getOrThrow(yield* outbox.get(f.stopEffectId)).status, fanOutStatus);
      assert.equal(
        yield* projections.hasRunInterruptRequest(childId, f.run.id),
        markerOnlyStop !== undefined,
      );
    }
    if (stop === "before send" && "useAncestor" in scenario) {
      const claim = Option.getOrThrow(yield* outbox.get(f.stopEffectId));
      yield* outbox.retry({
        effectId: claim.id,
        workerId: f.stopWorkerId,
        claim,
        delayMs: 0,
        error: "Release the delayed fan-out.",
      });
      const worker = yield* Worker.OrchestrationEffectWorkerV2;
      assert.isTrue(yield* worker.runUrgentOnce());
      assert.equal(Option.getOrThrow(yield* outbox.get(f.stopEffectId)).status, "succeeded");
      assert.equal((yield* projections.getRun(childId, f.run.id))?.status, "starting");
      assert.isFalse(yield* projections.hasRunInterruptRequest(childId, f.run.id));
    }
    if (markerOnlyStop !== undefined) {
      const child = yield* projections.getThreadProjection(childId);
      assert.deepInclude(
        child.runs.find((run) => run.id === f.run.id),
        {
          status: "interrupted",
          startedAt: null,
        },
      );
      const attempt = child.attempts.find((attempt) => attempt.id === f.attempt.id)!;
      assert.deepInclude(attempt, { status: "interrupted", providerTurnId: null });
      assert.isNull(attempt.providerSettlement ?? null);
      assert.equal(child.nodes.find((node) => node.id === f.run.rootNodeId)?.status, "interrupted");
      assert.isEmpty(child.providerTurns);
      assert.lengthOf(
        child.turnItems.filter(
          (item) => item.runId === f.run.id && item.type === "run_interrupt_result",
        ),
        1,
      );
    } else if (sends === 0 && stop !== "after prior lease") {
      const child = yield* projections.getThreadProjection(childId);
      assert.deepInclude(
        child.runs.find((run) => run.id === f.run.id),
        {
          status: "failed",
          startedAt: null,
        },
      );
      const attempt = child.attempts.find((attempt) => attempt.id === f.attempt.id)!;
      assert.deepInclude(attempt, { status: "failed", startedAt: null, providerTurnId: null });
      assert.isNull(attempt.providerSettlement ?? null);
      assert.deepInclude(
        child.nodes.find((node) => node.id === f.run.rootNodeId),
        {
          status: "failed",
          startedAt: null,
          providerTurnId: null,
        },
      );
      assert.isEmpty(child.providerTurns);
      assert.isTrue(
        child.turnItems.some(
          (item) =>
            item.runId === f.run.id &&
            item.type === "error" &&
            item.title ===
              (stopAfterClaim ? "Recovered turn could not start" : "Recovered turn did not start"),
        ),
      );
    }
    if (stop === "after prior lease") {
      const child = yield* projections.getThreadProjection(childId);
      assert.deepInclude(
        child.runs.find((run) => run.id === f.run.id),
        { status: "starting" },
      );
      assert.deepInclude(
        child.attempts.find((attempt) => attempt.id === f.attempt.id),
        {
          status: "pending",
          providerTurnId: null,
        },
      );
      assert.isEmpty(child.providerTurns);
    }
    if (source === "delegated" && (stop === "before claim" || stop === "failed fan-out")) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const laterCommandId = CommandId.make("command:recovery-child:later-user-message");
      const laterMessageId = MessageId.make("message:recovery-child:later-user-message");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: laterCommandId,
        threadId: childId,
        messageId: laterMessageId,
        text: "Start a new turn after the parent Stop",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const child = yield* projections.getThreadProjection(childId);
      assert.deepEqual(
        {
          recoveryRun: child.runs.find((run) => run.id === f.run.id)?.status,
          recoveryAttempt: child.attempts.find((attempt) => attempt.id === f.attempt.id)?.status,
          recoveryRoot: child.nodes.find((node) => node.id === f.run.rootNodeId)?.status,
          laterRun: child.runs.find((run) => run.userMessageId === laterMessageId)?.status,
          laterEffects: (yield* outbox.listByCommandId(laterCommandId)).filter(
            (effect) => effect.request.type === "provider-turn.start",
          ).length,
        },
        {
          recoveryRun: "failed",
          recoveryAttempt: "failed",
          recoveryRoot: "failed",
          laterRun: "starting",
          laterEffects: 1,
        },
      );
      assert.equal(Option.getOrThrow(yield* outbox.get(f.stopEffectId)).status, fanOutStatus);
      const parentCommandId = CommandId.make("command:recovery-parent:later-user-message");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: parentCommandId,
        threadId: parentId,
        messageId: MessageId.make("message:recovery-parent:later-user-message"),
        text: "Continue the parent thread",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      assert.deepInclude(
        (yield* outbox.listByCommandId(parentCommandId)).find(
          (effect) => effect.request.type === "provider-turn.start",
        ),
        { status: "pending", attemptCount: 0 },
      );
    }
  }).pipe(Effect.provide(runtime)),
);

it.effect.each([
  "fan-out first",
  "continuation first",
  "later source",
  "later steering attempt",
  "pruned later delegation",
  "Stop after continuation acceptance",
  "Stop after start capture",
] as const)("orders a completed child's continuation with %s", (order) =>
  Effect.gen(function* () {
    const later =
      order === "later source" ||
      order === "later steering attempt" ||
      order === "pruned later delegation";
    const stopAfterAdmission =
      order === "Stop after continuation acceptance" || order === "Stop after start capture";
    const f = yield* fixture("delegated", false, false, true, order === "pruned later delegation");
    const projections = yield* Projections.ProjectionStoreV2;
    const outbox = yield* Outbox.EffectOutboxV2;
    const sink = yield* EventSink.EventSinkV2;
    const worker = yield* Worker.OrchestrationEffectWorkerV2;
    const now = yield* DateTime.now;
    if (later && order !== "later steering attempt") yield* f.recordStop;
    yield* f.send;
    const { subagents } = yield* projections.getThreadRecords(parentId, ["subagents"]);
    const task = subagents.find((item) => item.id === taskId)!;
    yield* projections.apply({
      type: "subagent.updated",
      id: eventId("completed-follow-up-task"),
      threadId: parentId,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Done", completedAt: now },
    });
    if (!stopAfterAdmission && (!later || order === "later steering attempt")) yield* f.recordStop;
    let activeAttemptId = f.run.activeAttemptId;
    if (order === "later steering attempt") {
      const attempt: OrchestrationV2RunAttempt = {
        ...f.attempt,
        id: RunAttemptId.make("attempt:later-steering"),
        reason: "steering_restart",
        attemptOrdinal: 2,
      };
      activeAttemptId = attempt.id;
      yield* sink.commitCommand({
        commandId: CommandId.make("command:fixture:later-steering"),
        commandType: "message.dispatch",
        threadId: childId,
        acceptedAt: now,
        events: [
          {
            type: "run-attempt.created",
            id: eventId("later-steering"),
            threadId: childId,
            runId: f.run.id,
            occurredAt: now,
            payload: attempt,
          },
        ],
        effects: [],
      });
    }
    if (order === "pruned later delegation") {
      const sql = yield* SqlClient.SqlClient;
      const [birth] = yield* sql<{ sequence: number }>`
        SELECT sequence FROM orchestration_events WHERE event_id = ${eventId("start")}
      `;
      assert.include(yield* pruneEventLogLikeUpstream(birth!.sequence), birth!.sequence);
      assert.lengthOf(
        yield* sql`
        SELECT 1 FROM orchestration_events WHERE event_id = ${eventId("child")}
      `,
        1,
      );
    }
    yield* outbox.cancelUnsettled({
      threadId: childId,
      effectTypes: ["provider-turn.start"],
      reason: "Restore the source as a completed run with lost background work.",
    });
    yield* projections.apply({
      type: "run.updated",
      id: eventId("completed-source"),
      threadId: childId,
      runId: f.run.id,
      occurredAt: now,
      payload: {
        ...f.run,
        activeAttemptId,
        status: "completed",
        startedAt: now,
        completedAt: now,
        restartCancelledBackgroundWork: [
          { kind: "monitor", label: "Awaited check", awaited: true },
        ],
      },
    });
    const effectId = `effect:restart-continuation:${f.run.id}`;
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:fixture:reconcile"),
        threadId: childId,
        request: { type: "provider-runtime.continue", sourceRunId: f.run.id },
      },
    ]);
    if (order === "fan-out first") {
      assert.isTrue(yield* worker.runUrgentOnce());
      assert.equal(Option.getOrThrow(yield* outbox.get(f.stopEffectId)).status, "succeeded");
      assert.isTrue(yield* projections.hasRunInterruptRequest(childId, f.run.id));
    } else if (!stopAfterAdmission) {
      yield* f.parkStop;
    }
    assert.isTrue(yield* worker.runOnce());
    assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "succeeded");
    const { runs } = yield* projections.getThreadRecords(childId, ["runs"]);
    const continuations = runs.filter((run) => run.restartContinuationOfRunId === f.run.id);
    assert.lengthOf(continuations, later || stopAfterAdmission ? 1 : 0);
    const starts = (yield* outbox.listByThreadId(childId)).filter(
      ({ request, status }) => request.type === "provider-turn.start" && status === "pending",
    );
    assert.lengthOf(starts, continuations.length);
    if (later) {
      const claim = yield* outbox.claimNext({ workerId: "later-continuation" });
      assert.deepInclude(Option.getOrThrow(claim), {
        id: starts[0]!.id,
        status: "running",
        attemptCount: 1,
      });
    }
    if (order === "Stop after continuation acceptance") {
      yield* f.recordStop;
      yield* f.parkStop;
      assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "must-not-claim-start" })));
      assert.deepInclude(Option.getOrThrow(yield* outbox.get(starts[0]!.id)), {
        status: "pending",
        attemptCount: 0,
      });
      assert.isTrue(
        yield* outbox.retry({
          effectId: f.stopEffectId,
          workerId: f.stopWorkerId,
          error: "Release the parked fan-out",
          delayMs: 0,
        }),
      );
      assert.isTrue(yield* worker.runUrgentOnce());
      assert.equal(
        (yield* projections.getRun(childId, continuations[0]!.id))?.status,
        "interrupted",
      );
      assert.deepInclude(Option.getOrThrow(yield* outbox.get(starts[0]!.id)), {
        status: "cancelled",
        attemptCount: 0,
      });
    }
    if (order === "Stop after start capture") {
      const run = continuations[0]!;
      const admission = yield* StartAdmission;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let refusal: string | undefined;
      const { providerThreads } = yield* projections.getThreadRecords(childId, ["providerThreads"]);
      const providerThread = providerThreads.find((item) => item.id === run.providerThreadId)!;
      const executor = Layer.succeed(Worker.OrchestrationEffectExecutorV2, {
        execute: (effect) =>
          Effect.gen(function* () {
            assert.equal(effect.id, starts[0]!.id);
            const token = yield* admission.capture({
              threadId: childId,
              run,
              attemptId: run.activeAttemptId!,
              providerThread,
            });
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            const result = yield* Effect.result(token.revalidate);
            if (Result.isFailure(result)) refusal = result.failure.message;
          }).pipe(
            Effect.mapError(
              (cause) =>
                new Worker.OrchestrationEffectExecutionError({
                  effectType: effect.request.type,
                  effectId: effect.id,
                  cause,
                }),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const worker = yield* Worker.OrchestrationEffectWorkerV2;
        const dispatch = yield* worker.runOnce().pipe(Effect.forkChild);
        yield* Effect.raceFirst(
          Deferred.await(entered),
          Fiber.join(dispatch).pipe(Effect.andThen(Effect.die("No start admission."))),
        );
        yield* f.recordStop;
        yield* f.parkStop;
        yield* Deferred.succeed(release, undefined);
        assert.isTrue(yield* Fiber.join(dispatch));
      }).pipe(
        Effect.provide(
          Worker.layerWithOptions({ workerId: "claimed-continuation-start" }).pipe(
            Layer.provide(executor),
          ),
        ),
      );
      assert.include(refusal ?? "", "no longer has current execution authority");
    }
  }).pipe(Effect.provide(runtime)),
);

it.effect("orders an already-admitted continuation by its original source", () =>
  Effect.gen(function* () {
    const f = yield* fixture("delegated", false, false, true);
    yield* f.send;
    yield* f.recordStop;
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const continuationId = RunId.make("run:previously-admitted-continuation");
    const retryId = RunId.make("run:previously-admitted-continuation-retry");
    const laterSendId = RunId.make("run:later-genuine-send");
    yield* sink.write({
      events: [
        { id: continuationId, restartContinuationOfRunId: f.run.id },
        { id: retryId, restartContinuationOfRunId: continuationId },
        { id: laterSendId },
      ].map((payload, index) => ({
        type: "run.created" as const,
        id: eventId(`retained-run-${index}`),
        threadId: childId,
        runId: payload.id,
        occurredAt: now,
        payload: { ...f.run, ...payload, ordinal: index + 2, activeAttemptId: null },
      })),
    });
    assert.deepEqual(
      yield* readRunsOutsideDelegatedStop(
        sql,
        { threadId: ancestorId, commandId: f.stopCommandId },
        childId,
        [continuationId, retryId, laterSendId],
      ),
      [{ run_id: laterSendId }],
    );
  }).pipe(Effect.provide(runtime)),
);

it.effect.each(["before Stop", "after Stop"] as const)(
  "orders a continuation's steering restart accepted %s",
  (ordering) =>
    Effect.gen(function* () {
      const f = yield* fixture("delegated", false, false, true);
      yield* f.send;
      const outbox = yield* Outbox.EffectOutboxV2;
      const projections = yield* Projections.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const worker = yield* Worker.OrchestrationEffectWorkerV2;
      const now = yield* DateTime.now;
      const settleStart = (id: string) =>
        Effect.gen(function* () {
          const workerId = "fixture-completed-start";
          const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
          assert.equal(claim.id, id);
          assert.isTrue(yield* outbox.succeed({ effectId: claim.id, workerId, claim }));
        });
      yield* settleStart(f.originalId);
      yield* projections.apply({
        type: "run.updated",
        id: eventId("completed-steered-source"),
        threadId: childId,
        runId: f.run.id,
        occurredAt: now,
        payload: { ...f.run, status: "completed", startedAt: now, completedAt: now },
      });
      const runId = RunId.make("run:steered-continuation");
      const attemptId = RunAttemptId.make("attempt:steered-continuation");
      const rootNodeId = NodeId.make("node:steered-continuation");
      const context = { threadId: childId, runId, occurredAt: now };
      const continuationCommand = CommandId.make("command:fixture:steered-continuation");
      const startEffectId = `effect:${continuationCommand}:provider-turn.start:${runId}`;
      const continuation: OrchestrationV2Run = {
        ...f.run,
        id: runId,
        ordinal: f.run.ordinal + 1,
        activeAttemptId: attemptId,
        rootNodeId,
        restartContinuationOfRunId: f.run.id,
        status: "running",
        startedAt: now,
      };
      yield* sink.commitCommand({
        commandId: continuationCommand,
        commandType: "message.dispatch",
        threadId: childId,
        acceptedAt: now,
        events: [
          {
            ...context,
            id: eventId("steered-continuation"),
            type: "run.created",
            payload: continuation,
          },
          {
            ...context,
            id: eventId("first-continuation-attempt"),
            type: "run-attempt.created",
            payload: { ...f.attempt, id: attemptId, runId, rootNodeId },
          },
        ],
        effects: [
          {
            id: startEffectId,
            commandId: continuationCommand,
            threadId: childId,
            request: { type: "provider-turn.start", runId },
          },
        ],
      });
      yield* settleStart(startEffectId);
      const later = ordering === "after Stop";
      if (later) yield* f.recordStop;
      const restartCommand = CommandId.make("command:fixture:restart-steered-continuation");
      const providerTurnId = ProviderTurnId.make("turn:steered-continuation");
      const restartEffectId = `effect:${restartCommand}:provider-turn.restart:${providerTurnId}`;
      const restartAttemptId = RunAttemptId.make("attempt:restarted-continuation");
      const { nodes } = yield* projections.getThreadRecords(childId, ["nodes"]);
      const originalRoot = nodes.find((node) => node.id === f.run.rootNodeId)!;
      yield* sink.commitCommand({
        commandId: restartCommand,
        commandType: "message.dispatch",
        threadId: childId,
        acceptedAt: now,
        events: [
          {
            ...context,
            id: eventId("continuation-restart-attempt"),
            type: "run-attempt.created",
            payload: {
              ...f.attempt,
              id: restartAttemptId,
              runId,
              rootNodeId,
              attemptOrdinal: 2,
              reason: "steering_restart",
            },
          },
          {
            ...context,
            id: eventId("continuation-restart-root"),
            type: "node.updated",
            payload: { ...originalRoot, id: rootNodeId, runId, rootNodeId },
          },
          {
            ...context,
            id: eventId("continuation-restarting"),
            type: "run.updated",
            payload: { ...continuation, status: "starting", activeAttemptId: restartAttemptId },
          },
        ],
        effects: [
          {
            id: restartEffectId,
            commandId: restartCommand,
            threadId: childId,
            request: {
              type: "provider-turn.restart",
              runId,
              providerThreadId: f.provider.id,
              providerSessionId: f.provider.providerSessionId!,
              providerTurnId,
              interruptedAttemptId: attemptId,
            },
          },
        ],
      });
      if (!later) yield* f.recordStop;
      assert.lengthOf(yield* admitsRestartContinuation(sql, childId, runId), later ? 1 : 0);
      assert.isTrue(yield* worker.runUrgentOnce());
      assert.equal(Option.getOrThrow(yield* outbox.get(f.stopEffectId)).status, "succeeded");
      assert.equal(yield* projections.hasRunInterruptRequest(childId, runId), !later);
      assert.equal(
        (yield* projections.getRun(childId, runId))?.status,
        later ? "starting" : "interrupted",
      );
      assert.deepInclude(Option.getOrThrow(yield* outbox.get(restartEffectId)), {
        status: later ? "pending" : "cancelled",
        attemptCount: 0,
      });
    }).pipe(Effect.provide(runtime)),
);

it.effect.each([
  "older run",
  "later queued input",
  "cancelled later queue entry",
  "pruned later run",
  "pruned older birth",
  "later attempt",
  "older cancelled continuation",
  "older completed continuation",
] as const)("limits the real delayed Stop fan-out with %s", (scenario) =>
  Effect.gen(function* () {
    const f = yield* fixture("delegated", false, false, true);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* Projections.ProjectionStoreV2;
    const outbox = yield* Outbox.EffectOutboxV2;
    const laterMessageId = MessageId.make("message:after-older-stop");
    const olderMessageId = MessageId.make("message:before-older-stop");
    const continuationStatus =
      scenario === "older cancelled continuation"
        ? "cancelled"
        : scenario === "older completed continuation"
          ? "completed"
          : undefined;
    const requestSettlement = Effect.gen(function* () {
      const now = yield* DateTime.now;
      const commandId = CommandId.make("command:fixture:self-settlement");
      const selfSettlement = {
        commandId,
        runId: f.run.id,
        mcpCredentialId: "fixture",
        providerInstanceId,
        providerSessionId: f.provider.providerSessionId!,
      };
      yield* sink.commitCommand({
        commandId,
        commandType: "thread.metadata.update",
        threadId: childId,
        acceptedAt: now,
        events: [
          {
            threadId: childId,
            occurredAt: now,
            id: eventId("self-settlement"),
            type: "thread.metadata-updated",
            payload: { ...(yield* projections.getThread(childId)), selfSettlement },
          },
        ],
        effects: [],
      });
      return selfSettlement;
    });
    const send = (messageId: MessageId) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:${messageId}`),
        threadId: childId,
        messageId,
        text: "Keep this input in its queue until eligible",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    if (scenario === "pruned later run") yield* f.recordStop;
    yield* f.send;
    if (scenario === "older run") yield* requestSettlement;
    if (scenario === "later queued input") yield* send(olderMessageId);
    if (scenario !== "pruned later run") yield* f.recordStop;
    if (scenario === "later queued input" || continuationStatus !== undefined)
      yield* send(laterMessageId);
    if (scenario === "cancelled later queue entry") {
      yield* projections.apply({
        type: "run.updated",
        id: eventId("older-running"),
        threadId: childId,
        runId: f.run.id,
        occurredAt: yield* DateTime.now,
        payload: { ...f.run, status: "running" },
      });
      yield* send(laterMessageId);
      const { runs } = yield* projections.getThreadRecords(childId, ["runs"]);
      const queued = runs.find((run) => run.userMessageId === laterMessageId)!;
      assert.equal(queued.status, "queued");
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("command:cancel-later-queue-entry"),
        threadId: childId,
        runId: queued.id,
      });
      assert.equal((yield* projections.getRun(childId, queued.id))?.status, "cancelled");
    }
    if (scenario === "pruned later run") {
      yield* pruneEventLogLikeUpstream(yield* sink.latestSequence({ threadId: childId }));
    }
    if (scenario === "pruned older birth") {
      const sql = yield* SqlClient.SqlClient;
      const [birth] = yield* sql<{ sequence: number }>`
          SELECT sequence FROM orchestration_events WHERE event_id = ${eventId("start")}
        `;
      assert.include(yield* pruneEventLogLikeUpstream(birth!.sequence), birth!.sequence);
      assert.lengthOf(
        yield* sql`
          SELECT 1 FROM orchestration_events WHERE event_id = ${eventId("attempt")}
        `,
        1,
      );
    }
    let laterSettlement: Effect.Success<typeof requestSettlement> | undefined;
    if (scenario === "later attempt") {
      const now = yield* DateTime.now;
      const nextAttempt = {
        ...f.attempt,
        id: RunAttemptId.make("attempt:after-older-stop"),
        attemptOrdinal: 2,
        reason: "steering_restart",
      } as const;
      const runEvent = { threadId: childId, runId: f.run.id, occurredAt: now };
      yield* sink.commitCommand({
        commandId: CommandId.make("command:restart-after-older-stop"),
        threadId: childId,
        commandType: "message.dispatch",
        acceptedAt: now,
        events: [
          {
            ...runEvent,
            id: eventId("attempt-after-stop"),
            type: "run-attempt.created",
            payload: nextAttempt,
          },
          {
            ...runEvent,
            id: eventId("run-after-stop"),
            type: "run.updated",
            payload: { ...f.run, activeAttemptId: nextAttempt.id },
          },
        ],
        effects: [],
      });
      laterSettlement = yield* requestSettlement;
    }
    if (continuationStatus !== undefined) {
      const now = yield* DateTime.now;
      // Load the recovered state without waking the queue reactor before fan-out.
      yield* projections.apply({
        type: "run.updated",
        id: eventId("restart-continuation-source"),
        threadId: childId,
        runId: f.run.id,
        occurredAt: now,
        payload: {
          ...f.run,
          status: continuationStatus,
          completedAt: now,
          ...(continuationStatus === "completed"
            ? {
                // Work in this conversation after the original delegation finished.
                delegatedTaskId: undefined,
                startedAt: now,
                restartCancelledBackgroundWork: [
                  { kind: "monitor", label: "Awaited check", awaited: true },
                ],
              }
            : {}),
        },
      });
      yield* outbox.enqueue([
        {
          id: `effect:restart-continuation:${f.run.id}`,
          commandId: CommandId.make("command:fixture:reconcile"),
          threadId: childId,
          request: { type: "provider-runtime.continue", sourceRunId: f.run.id },
        },
      ]);
    }
    const worker = yield* Worker.OrchestrationEffectWorkerV2;
    assert.isTrue(yield* worker.runUrgentOnce());
    assert.equal(Option.getOrThrow(yield* outbox.get(f.stopEffectId)).status, "succeeded");
    const { runs } = yield* projections.getThreadRecords(childId, ["runs"]);
    assert.equal(
      runs.find((run) => run.id === f.run.id)?.status,
      scenario === "pruned later run" || scenario === "later attempt"
        ? "starting"
        : (continuationStatus ?? "interrupted"),
    );
    if (scenario === "later attempt" || scenario === "older run")
      assert.deepEqual(
        (yield* projections.getThread(childId)).selfSettlement,
        laterSettlement ?? null,
      );
    if (scenario === "later queued input")
      assert.isTrue(runs.find((run) => run.userMessageId === olderMessageId)?.queueHeld);
    if (scenario === "later queued input" || continuationStatus !== undefined) {
      const laterRun = runs.find((run) => run.userMessageId === laterMessageId);
      assert.equal(laterRun?.status, "queued");
      assert.isFalse(laterRun?.queueHeld ?? false);
    }
    if (continuationStatus !== undefined) {
      const stopRequested = yield* projections.hasRunInterruptRequest(childId, f.run.id);
      const continued = CommandId.make("command:fixture:restart-continuation");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: continued,
        threadId: childId,
        messageId: MessageId.make("message:fixture:restart-continuation"),
        text: "Continue.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
        restartContinuationOfRunId: f.run.id,
      });
      assert.isTrue(stopRequested);
      assert.isEmpty(yield* outbox.listByCommandId(continued));
    }
  }).pipe(Effect.provide(runtime)),
);
