/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// Notification-delivery cases dropped when the upstream test file replaced Jones's, plus the
// worker-level case the executor cases cannot reach: an unknown notification delivery settles as
// a failed outbox row and is never requeued for replay.
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as CheckpointRollbackService from "../../orchestration-v2/CheckpointRollbackService.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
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
import * as ServerSettings from "../../serverSettings.ts";
import { GoalNotificationDeliveryUnknown } from "../goals/GoalNotificationDelivery.ts";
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
