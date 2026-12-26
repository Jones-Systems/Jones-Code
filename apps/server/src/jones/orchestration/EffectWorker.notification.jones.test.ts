/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// Notification-delivery cases dropped when the upstream test file replaced Jones's, plus the
// worker-level case the executor cases cannot reach: an unknown notification delivery settles as
// a failed outbox row and is never requeued for replay.
import { assert, it } from "@effect/vitest";
import {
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
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeRetirementReceipt } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointRollbackService from "../../orchestration-v2/CheckpointRollbackService.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import { OrchestratorProjectionError } from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnControlService from "../../orchestration-v2/ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "../../orchestration-v2/ProviderTurnStartService.ts";
import * as RunFinalizationService from "../../orchestration-v2/RunFinalizationService.ts";
import * as RuntimeRequestService from "../../orchestration-v2/RuntimeRequestService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "../../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { GoalNotificationDeliveryUnknown } from "../goals/GoalNotificationDelivery.ts";
import { WriterRetirementPendingError } from "../providerRetirement/admissionWait.ts";
import * as RestartPreparation from "./RestartPreparation.ts";

const threadId = ThreadId.make("thread:effect-worker-notification");
const oldSessionId = ProviderSessionId.make("provider-session:effect-worker-notification:old");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-notification");
const providerTurnId = ProviderTurnId.make("provider-turn:effect-worker-notification");
const runId = RunId.make("run:effect-worker-notification");

function steerEffect(now: DateTime.Utc, id: string, messageId: MessageId) {
  const timestamp = DateTime.formatIso(now);
  const effect: EffectOutbox.OrchestrationEffectV2 = {
    id,
    commandId: CommandId.make(`command:${id}`),
    threadId,
    request: {
      type: "provider-turn.steer",
      providerSessionId: oldSessionId,
      providerThreadId,
      providerTurnId,
      messageId,
    },
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "test-worker",
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    lastError: null,
  };
  return effect;
}

// A trimmed copy of the executor harness in orchestration-v2/EffectWorker.test.ts, kept local so
// that upstream test stays upstream. Only the ports a notification steer touches are configurable.
function layerExecutorFor(input: {
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
}) {
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      ProviderTurnControlService.ProviderTurnControlServiceV2.of({
        interrupt: () => Effect.void,
        steer: input.steer ?? (() => Effect.void),
        applyModelSelection: () => Effect.void,
        applyThreadTitle: () => Effect.void,
        interruptAndAwaitTerminal: () => Effect.void,
      }),
    ),
    Layer.succeed(
      ProviderSessionManager.ProviderSessionManagerV2,
      ProviderSessionManager.ProviderSessionManagerV2.of({
        shutdown: Effect.void,
        holdForTurnStart: (_input, effect) => effect,
        open: () => Effect.die("unused open"),
        get: () => Effect.succeedNone,
        isLive: () => Effect.succeed(false),
        checkCompatible: () => Effect.void,
        isMcpCallerAttached: () => Effect.succeed(false),
        close: () => Effect.void,
        closeInstance: () => Effect.void,
        release: () => Effect.void,
        detach: () => Effect.void,
        otherWorkingThreads: () => Effect.succeed([]),
        releaseUnlessBusy: () => Effect.succeed(true),
        forgetLoadedProviderThread: () => Effect.void,
        subscribePromptSuggestion: () => Stream.empty,
      }),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () => Effect.void,
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({ execute: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
    ),
    Layer.succeed(
      ThreadTitleRegenerationService.ThreadTitleRegenerationService,
      ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
        execute: () => Effect.void,
      }),
    ),
  );
  return EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDependencies,
        Layer.mock(ThreadManagementService.ThreadManagementService)(input.threads ?? {}),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
          getByCommandId: () => Effect.succeedNone,
        }),
        Layer.mock(RestartPreparation.RestartPreparation)({
          recordSteerFailure: () => Effect.void,
        }),
        ServerSettings.layerTest({}),
      ),
    ),
  );
}

it.effect(
  "requeues a definitively undelivered notification with stable message and command identity",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const messageId = MessageId.make("notification-steer-race");
      const notification = {
        source: { kind: "monitor" as const },
        outcome: "updated",
        summary: "PR ready",
      };
      const commands: unknown[] = [];
      const effect = steerEffect(now, "effect:notification-steer-race", messageId);
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute(effect);
        yield* executor.execute(effect);
        assert.lengthOf(commands, 2);
        assert.deepEqual(commands[0], commands[1]);
        assert.nestedPropertyVal(commands[0], "dispatchMode.type", "queue_after_active");
        assert.propertyVal(commands[0], "messageId", messageId);
        assert.deepEqual((commands[0] as { notification: unknown }).notification, notification);
      }).pipe(
        Effect.provide(
          layerExecutorFor({
            steer: () =>
              Effect.fail(
                new ProviderTurnControlService.ProviderTurnControlError({
                  threadId,
                  operation: "steer",
                  providerTurnId,
                  turnCompleted: true,
                }),
              ),
            threads: {
              getThreadRecords: () =>
                Effect.succeed({
                  messages: [
                    {
                      id: messageId,
                      runId,
                      text: "PR ready",
                      attachments: [],
                      createdBy: "agent",
                      creationSource: "server",
                      notification,
                    },
                  ],
                  runs: [
                    {
                      id: runId,
                      status: "completed",
                      modelSelection: { instanceId: "codex", model: "test" },
                    },
                  ],
                } as never),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return {} as never;
                }),
            },
          }),
        ),
      );
    }),
);

it.effect.each(["success", "unknown"] as const)(
  "retains notification delivery evidence when metadata becomes unavailable after %s",
  (outcome) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const messageId = MessageId.make("notification-post-send-read-failure");
      let sent = false;
      let sends = 0;
      const effect = steerEffect(now, "effect:notification-post-send-read-failure", messageId);
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        const result = yield* executor.execute(effect).pipe(Effect.result);
        assert.equal(sends, 1);
        if (outcome === "success") assert.equal(result._tag, "Success");
        else {
          assert.equal(result._tag, "Failure");
          if (result._tag === "Failure")
            assert.nestedPropertyVal(
              result.failure,
              "cause._tag",
              "GoalNotificationDeliveryUnknown",
            );
        }
      }).pipe(
        Effect.provide(
          layerExecutorFor({
            steer: () =>
              Effect.gen(function* () {
                sent = true;
                sends++;
                if (outcome === "unknown")
                  return yield* new ProviderTurnControlService.ProviderTurnControlError({
                    threadId,
                    operation: "steer",
                    providerTurnId,
                    cause: "Response unavailable after send",
                  });
              }),
            threads: {
              getThreadRecords: () =>
                Effect.suspend(() =>
                  sent
                    ? Effect.fail(
                        new OrchestratorProjectionError({
                          threadId,
                          cause: "Metadata unavailable after send",
                        }),
                      )
                    : Effect.succeed({
                        messages: [
                          {
                            id: messageId,
                            runId,
                            text: "PR ready",
                            attachments: [],
                            createdBy: "agent",
                            creationSource: "server",
                            notification: {
                              source: { kind: "monitor" },
                              outcome: "updated",
                              summary: "PR ready",
                            },
                          },
                        ],
                        runs: [
                          { id: runId, modelSelection: { instanceId: "codex", model: "test" } },
                        ],
                      } as never),
                ),
            },
          }),
        ),
      );
    }),
);

it.effect.each([
  { name: "unknown notification delivery", unknown: true },
  { name: "an ordinary execution failure", unknown: false },
] as const)(
  "settles $name as the worker's failed or retry outbox state, never replaying a possible send",
  ({ unknown }) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const effect = steerEffect(
        now,
        "effect:notification-worker-settlement",
        MessageId.make("notification-worker-settlement"),
      );
      const settled = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (state: string) =>
        Ref.update(settled, (current) => [...current, state]).pipe(Effect.as(true));
      let executions = 0;
      const outbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
        claimNext: () => Effect.succeedSome(effect),
        get: () => Effect.succeedSome(effect),
        awaitCancellation: () => Effect.never,
        clearCancellation: () => Effect.void,
        succeed: () => record("succeeded"),
        fail: () => record("failed"),
        retry: () => record("retried"),
      });
      const executor = Layer.succeed(
        EffectWorker.OrchestrationEffectExecutorV2,
        EffectWorker.OrchestrationEffectExecutorV2.of({
          execute: () =>
            Effect.suspend(() => {
              executions++;
              return Effect.fail(
                new EffectWorker.OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause: unknown
                    ? new GoalNotificationDeliveryUnknown({
                        cause: "Response unavailable after send",
                      })
                    : "provider was unreachable before the send",
                }),
              );
            }),
        }),
      );
      const layer = EffectWorker.layerWithOptions({ workerId: "notification-settlement" }).pipe(
        Layer.provide(Layer.merge(outbox, executor)),
      );
      const ran = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
        Effect.flatMap((worker) => worker.runOnce()),
        Effect.provide(layer),
      );
      assert.isTrue(ran);
      assert.equal(executions, 1);
      assert.deepEqual(yield* Ref.get(settled), [unknown ? "failed" : "retried"]);
    }),
);

it.effect(
  "a writer that takes 30s to close during a handoff restart through EffectWorker still starts the intended successor",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const restartThreadId = ThreadId.make("thread:effect-worker-slow-handoff");
      const restartRunId = RunId.make("run:effect-worker-slow-handoff");
      const oldAttemptId = RunAttemptId.make("attempt:slow-handoff:old");
      const newAttemptId = RunAttemptId.make("attempt:slow-handoff:new");
      const newNodeId = NodeId.make("node:slow-handoff:new");
      const oldTurnId = ProviderTurnId.make("turn:slow-handoff:old");
      const sourceSessionId = ProviderSessionId.make("session:slow-handoff:old");
      const targetSessionId = ProviderSessionId.make("session:slow-handoff:new");
      const sourceProviderThreadId = ProviderThreadId.make("provider-thread:slow-handoff:old");
      const targetProviderThreadId = ProviderThreadId.make("provider-thread:slow-handoff:new");
      const sourceInstanceId = ProviderInstanceId.make("codex-primary");
      const targetInstanceId = ProviderInstanceId.make("codex-shadow");
      const driver = ProviderDriverKind.make("codex");
      const nativeThreadRef = {
        driver,
        nativeId: "native-thread:slow-handoff",
        strength: "strong" as const,
      };
      const sourceProviderThread = {
        id: sourceProviderThreadId,
        driver,
        providerInstanceId: sourceInstanceId,
        providerSessionId: sourceSessionId,
        appThreadId: restartThreadId,
        ownerNodeId: null,
        nativeThreadRef,
        nativeConversationHeadRef: null,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        runtimeIdentity: {
          runtimeGeneration: "generation:slow-handoff:old",
          requested: {
            providerInstanceId: sourceInstanceId,
            providerDriver: driver,
            model: "gpt-5.4",
            serviceTier: null,
          },
          observed: {
            backend: { status: "unknown" as const },
            model: { status: "unknown" as const },
            account: { status: "unknown" as const },
            serviceTier: { status: "unknown" as const },
          },
        },
      };
      const targetProviderThread = {
        id: targetProviderThreadId,
        driver,
        providerInstanceId: targetInstanceId,
        providerSessionId: targetSessionId,
        appThreadId: restartThreadId,
        ownerNodeId: null,
        nativeThreadRef,
        nativeConversationHeadRef: null,
        status: "not_loaded" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const binding = {
        threadId: restartThreadId,
        providerThreadId: sourceProviderThreadId,
        providerSessionId: sourceSessionId,
        providerInstanceId: sourceInstanceId,
        driver,
        nativeThreadId: nativeThreadRef.nativeId,
        runtimeGeneration: "generation:slow-handoff:old",
      };
      const oldTurn = {
        id: oldTurnId,
        providerThreadId: sourceProviderThreadId,
        nodeId: NodeId.make("node:slow-handoff:old"),
        runAttemptId: oldAttemptId,
        nativeTurnRef: {
          driver,
          nativeId: "native-turn:slow-handoff:old",
          strength: "strong" as const,
        },
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      };
      const restartCommandId = CommandId.make("command:slow-handoff-restart");
      const closed = yield* Deferred.make<RuntimeRetirementReceipt>();
      const detachEntered = yield* Deferred.make<void>();
      let detachStarted = false;
      const startedRuns: Array<RunId> = [];
      const failedRuns: Array<RunId> = [];

      const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const eventLayer = EventSink.layer.pipe(Layer.provideMerge(stores));
      const restartLayer = RestartPreparation.layer.pipe(Layer.provideMerge(eventLayer));
      const executorLayer = EffectWorker.layerExecutor.pipe(
        Layer.provide(
          Layer.mergeAll(
            stores,
            restartLayer,
            Layer.effect(
              ProviderTurnControlService.ProviderTurnControlServiceV2,
              Effect.map(EventSink.EventSinkV2, (sink) =>
                ProviderTurnControlService.ProviderTurnControlServiceV2.of({
                  interrupt: () => Effect.void,
                  steer: () => Effect.void,
                  applyModelSelection: () => Effect.void,
                  applyThreadTitle: () => Effect.void,
                  interruptAndAwaitTerminal: () =>
                    sink
                      .write({
                        events: [
                          {
                            id: EventId.make("slow-handoff:old-turn:interrupted"),
                            type: "provider-turn.updated",
                            threadId: restartThreadId,
                            occurredAt: now,
                            payload: { ...oldTurn, status: "interrupted", completedAt: now },
                          },
                        ],
                      })
                      .pipe(Effect.asVoid, Effect.orDie),
                }),
              ),
            ).pipe(Layer.provide(eventLayer)),
            Layer.succeed(
              ProviderSessionManager.ProviderSessionManagerV2,
              ProviderSessionManager.ProviderSessionManagerV2.of({
                shutdown: Effect.void,
                holdForTurnStart: (_input, effect) => effect,
                open: () => Effect.die("unused open"),
                get: () => Effect.succeedNone,
                isLive: () => Effect.succeed(false),
                checkCompatible: () => Effect.void,
                isMcpCallerAttached: () => Effect.succeed(false),
                close: () => Effect.void,
                closeInstance: () => Effect.void,
                release: () => Effect.void,
                captureThreadRetirement: () =>
                  Effect.sync(() =>
                    detachStarted ? { binding, awaitRetired: Deferred.await(closed) } : null,
                  ),
                detach: () =>
                  Effect.gen(function* () {
                    detachStarted = true;
                    yield* Deferred.succeed(detachEntered, undefined);
                    yield* Effect.sleep("30 seconds").pipe(
                      Effect.andThen(
                        Deferred.succeed(closed, {
                          binding,
                          evidence: "thread_closed" as const,
                        }),
                      ),
                      Effect.forkDetach({ startImmediately: true }),
                    );
                    yield* Deferred.await(closed).pipe(
                      Effect.asVoid,
                      Effect.timeoutOrElse({
                        duration: "10 seconds",
                        orElse: () =>
                          new WriterRetirementPendingError({
                            providerSessionId: sourceSessionId,
                            awaitCompletion: Deferred.await(closed).pipe(Effect.asVoid),
                          }),
                      }),
                    );
                  }),
                otherWorkingThreads: () => Effect.succeed([]),
                releaseUnlessBusy: () => Effect.succeed(true),
                forgetLoadedProviderThread: () => Effect.void,
                subscribePromptSuggestion: () => Stream.empty,
              }),
            ),
            Layer.succeed(
              ProviderTurnStartService.ProviderTurnStartServiceV2,
              ProviderTurnStartService.ProviderTurnStartServiceV2.of({
                failStartingRun: (input) =>
                  Effect.sync(() => {
                    failedRuns.push(input.runId);
                  }),
                start: (input) =>
                  Effect.sync(() => {
                    startedRuns.push(input.runId);
                  }),
              }),
            ),
            Layer.succeed(
              RunFinalizationService.RunFinalizationService,
              RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
            ),
            Layer.succeed(
              CheckpointRollbackService.CheckpointRollbackServiceV2,
              CheckpointRollbackService.CheckpointRollbackServiceV2.of({
                execute: () => Effect.void,
              }),
            ),
            Layer.succeed(
              RuntimeRequestService.RuntimeRequestServiceV2,
              RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
            ),
            Layer.succeed(
              ThreadTitleRegenerationService.ThreadTitleRegenerationService,
              ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
                execute: () => Effect.void,
              }),
            ),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
            Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
              getByCommandId: () => Effect.succeedNone,
            }),
            ServerSettings.layerTest({}),
          ),
        ),
      );
      const testLayer = Layer.mergeAll(eventLayer, restartLayer, executorLayer);

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const preparation = yield* RestartPreparation.RestartPreparation;
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        const common = { threadId: restartThreadId, occurredAt: now };
        const seedEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            ...common,
            id: EventId.make("slow-handoff:thread"),
            type: "thread.created",
            payload: {
              id: restartThreadId,
              projectId: ProjectId.make("project:slow-handoff"),
              title: "Slow handoff",
              providerInstanceId: sourceInstanceId,
              modelSelection: { instanceId: sourceInstanceId, model: "gpt-5.4" },
              createdBy: "user",
              creationSource: "web",
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: sourceProviderThreadId,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: restartThreadId,
              },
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
          {
            ...common,
            id: EventId.make("slow-handoff:source-pt"),
            type: "provider-thread.updated",
            payload: sourceProviderThread,
          },
          {
            ...common,
            id: EventId.make("slow-handoff:old-attempt"),
            type: "run-attempt.created",
            payload: {
              id: oldAttemptId,
              runId: restartRunId,
              attemptOrdinal: 1,
              rootNodeId: oldTurn.nodeId,
              providerInstanceId: sourceInstanceId,
              providerThreadId: sourceProviderThreadId,
              providerTurnId: oldTurnId,
              reason: "initial",
              status: "superseded",
              providerSettlement: null,
              startedAt: now,
              completedAt: now,
            },
          },
          {
            ...common,
            id: EventId.make("slow-handoff:old-turn"),
            type: "provider-turn.updated",
            payload: oldTurn,
          },
        ];
        yield* sink.write({ events: seedEvents });
        yield* sink.write({
          commandId: restartCommandId,
          events: [
            {
              ...common,
              id: EventId.make("slow-handoff:target-pt"),
              type: "provider-thread.updated",
              payload: targetProviderThread,
            },
            {
              ...common,
              id: EventId.make("slow-handoff:run"),
              type: "run.updated",
              payload: {
                id: restartRunId,
                threadId: restartThreadId,
                ordinal: 1,
                providerInstanceId: targetInstanceId,
                modelSelection: { instanceId: targetInstanceId, model: "gpt-5.4" },
                providerThreadId: targetProviderThreadId,
                userMessageId: MessageId.make("message:slow-handoff"),
                rootNodeId: newNodeId,
                activeAttemptId: newAttemptId,
                status: "starting",
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
            {
              ...common,
              id: EventId.make("slow-handoff:new-attempt"),
              type: "run-attempt.created",
              payload: {
                id: newAttemptId,
                runId: restartRunId,
                attemptOrdinal: 2,
                rootNodeId: newNodeId,
                providerInstanceId: targetInstanceId,
                providerThreadId: targetProviderThreadId,
                providerTurnId: null,
                reason: "steering_restart",
                status: "pending",
                providerSettlement: null,
                startedAt: null,
                completedAt: null,
              },
            },
            {
              ...common,
              id: EventId.make("slow-handoff:new-node"),
              type: "node.updated",
              payload: {
                id: newNodeId,
                threadId: restartThreadId,
                runId: restartRunId,
                parentNodeId: null,
                rootNodeId: newNodeId,
                kind: "root_turn",
                status: "pending",
                countsForRun: true,
                providerThreadId: targetProviderThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: null,
                completedAt: null,
              },
            },
          ],
        });
        const timestamp = DateTime.formatIso(now);
        const restartEffect: EffectOutbox.OrchestrationEffectV2 = {
          id: "effect:slow-handoff-restart",
          commandId: restartCommandId,
          threadId: restartThreadId,
          request: {
            type: "provider-turn.restart",
            providerSessionId: sourceSessionId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: oldTurnId,
            interruptedAttemptId: oldAttemptId,
            runId: restartRunId,
            sessionTransition: {
              type: "replace",
              replacementProviderSessionId: targetSessionId,
              handoffProviderThread: sourceProviderThread,
            },
          },
          status: "running",
          attemptCount: 1,
          availableAt: timestamp,
          leaseOwner: "test-worker",
          createdAt: timestamp,
          updatedAt: timestamp,
          completedAt: null,
          lastError: null,
        };
        const fiber = yield* executor.execute(restartEffect).pipe(Effect.forkScoped);
        yield* Deferred.await(detachEntered);
        // After 10s, detach returns WriterRetirementPendingError; EffectWorker must pass it to
        // RestartPreparation's 2-minute observer rather than failing the handoff prematurely.
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual(failedRuns, []);
        assert.deepEqual(startedRuns, []);
        assert.isUndefined(fiber.pollUnsafe());
        // After 30s total, the writer closes and RestartPreparation starts the intended successor.
        yield* TestClock.adjust("20 seconds");
        yield* Fiber.join(fiber);
        assert.deepEqual(failedRuns, []);
        assert.deepEqual(startedRuns, [restartRunId]);
        yield* preparation.assertThreadOpen(restartThreadId);
      }).pipe(Effect.provide(testLayer));
    }),
);
