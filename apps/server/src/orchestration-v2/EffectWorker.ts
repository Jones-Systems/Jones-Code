import { makeRefusedStarts } from "../jones/provider/RefusedStarts.ts";
import { TASK_OWNED_STOP_RECEIPT } from "../jones/remoteDelegation/StopScope.ts";
import { interactiveRead } from "../jones/serverParallelism/readClassification.ts";
import { keepRunning } from "../jones/liveness/keepRunning.ts";
import { withRuntimeUseClaim } from "../jones/cleanup/RuntimeUseClaim.ts";
import { captureExclusiveSource } from "../jones/providerRetirement/exclusiveSource.ts";
import {
  CurrentTransferSource,
  readTransferSource,
} from "../jones/providerRetirement/transferSource.ts";
import { isAccountTransferDetach } from "../jones/providerRetirement/accountTransferRetirement.ts";
import {
  isRecoveryStartReplacement,
  pendingRecoveryStartSettlement,
  recoveryStartSettlementDelayMs,
} from "../jones/provider/RecoveryStartParentStop.ts";
import { RecoveryStartDenial } from "../jones/provider/RecoveryStartDenial.ts";
import {
  GoalNotificationDeliveryUnknown,
  isGoalNotificationDeliveryUnknown,
  isGoalNotificationNotDelivered,
} from "../jones/goals/GoalNotificationDelivery.ts";
import * as RuntimeStopStore from "../jones/runtime/RuntimeStopSqlite.ts";
import * as LegacyStorage from "../jones/legacyBootstrap/Storage.ts";
import * as LegacyCleanup from "../jones/legacyBootstrap/TerminalCleanupWorker.ts";
import * as SqlClient from "effect/sql/SqlClient";
import {
  sameOperationRequest,
  withOperation,
} from "../jones/workspaceLifecycle/NativeOperation.ts";
import { withOriginalTransition } from "../jones/workspaceLifecycle/NativeBoundary.ts";
import { LifecycleConfiguration } from "../jones/workspaceLifecycle/NativeSource.ts";
import {
  CurrentEffectClaim,
  EffectClaimLost,
  findEffectClaimLost,
  withActiveEffectClaim,
} from "../jones/workspaceLifecycle/ActiveEffectClaim.ts";
import * as RuntimeStop from "../jones/runtime/RuntimeStop.ts";
import { executeNativeProviderEffect } from "../jones/nativeCreation/NativeCreationProviderExecution.ts";
import { CommandId, type RunId } from "@t3tools/contracts/baseSchemas";
import { findProviderControlOutcomeUnknown } from "@t3tools/provider-core/server/jones/providerControlOutcome";
import { causeErrorTag, errorTag } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as Schedule from "effect/Schedule";
import * as SqlError from "effect/sql/SqlError";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import {
  increment,
  metricAttributes,
  orchestrationEffectClaimsTotal,
  orchestrationEffectQueueWait,
} from "../observability/Metrics.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import { DelegateLaunches, type LaunchSlot } from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import { isLaunchCompletion } from "./NotificationMailbox.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RestartPreparation from "../jones/orchestration/RestartPreparation.ts";
import { findSteerFailure } from "../jones/orchestration/LateSteer.ts";
import { reportLiveAnswerDeliveryFailure } from "../jones/orchestration/LiveAnswerRecovery.ts";
import {
  makeWakeSteerOutcomes,
  wakeSteerRedeliveryId,
  wakeSteerSettlementId,
} from "../jones/orchestration/DelegatedWakeDelivery.ts";
import {
  HoldRecoveredSteer,
  decideSteerDelivery,
  SteerBatchFollowUps,
  SteerBatchQueuePredecessors,
  SteerFollowUpQueuePlacement,
  restoreSteerBatchAfterProcessLoss,
  restoreSteerBatchRetry,
  planSteerBatchFollowUps,
  steerBatchRestoreReceiptId,
  steerFollowUpReceiptId,
  findPromotedSteerRun,
  makeDiscardedSteerBatchStore,
  unconfirmedSteer,
  unofferedSteer,
  unreportedSteer,
} from "../jones/orchestration/SteerRecovery.ts";
import { settleRunOfIdleTurn } from "../jones/orchestration/IdleTurnSettlement.ts";
import * as HostStartAdmissionBroker from "../jones/hostAdmission/HostStartAdmissionBroker.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";

export class OrchestrationEffectExecutionError extends Schema.TaggedError<OrchestrationEffectExecutionError>()(
  "OrchestrationEffectExecutionError",
  {
    effectId: Schema.String,
    effectType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * Do not apply this to `provider-turn.restart`: that compound effect also runs
 * detach and start. Swallowing a start failure that happens to mention
 * "is not active" would drop the outbox item without ever starting the
 * replacement turn.
 */
function isNonRetryableProviderTurnControlFailure(effectType: string, errorText: string): boolean {
  if (effectType !== "provider-turn.interrupt") {
    return false;
  }
  return (
    /is not active/i.test(errorText) ||
    /hard teardown is already in progress/i.test(errorText) ||
    /treating as already interrupted/i.test(errorText) ||
    /treating as already stopped/i.test(errorText)
  );
}

const isOrchestrationEffectExecutionError = Schema.is(OrchestrationEffectExecutionError);

class SteerDeliveryReceiptError extends Schema.TaggedError<
  SteerDeliveryReceiptError,
  { readonly brand: unique symbol }
>()("SteerDeliveryReceiptError", { cause: Schema.Defect() }) {}

const isSteerDeliveryReceiptError = Schema.is(SteerDeliveryReceiptError);

class SteerBatchRestoreError extends Schema.TaggedError<
  SteerBatchRestoreError,
  { readonly brand: unique symbol }
>()("SteerBatchRestoreError", { cause: Schema.Defect() }) {}

const isSteerBatchRestoreError = Schema.is(SteerBatchRestoreError);

// Keep an owner for starting runs when persistence or restart cleanup fails.
const ownsStartingRun = (request: EffectOutbox.OrchestrationEffectV2["request"]) =>
  request.type === "provider-turn.start" ||
  request.type === "provider-turn.restart" ||
  (request.type === "provider-session.detach" && request.handoffRunId !== undefined);

const cannotSettleRun = (cause: Cause.Cause<unknown>) =>
  Cause.findErrorOption(cause).pipe(
    Option.exists(
      (error) =>
        isOrchestrationEffectExecutionError(error) &&
        ProviderTurnStartService.isProviderTurnStartRunStateMissingError(error.cause),
    ),
  );

export interface OrchestrationEffectExecutorV2Shape {
  readonly recordNonRetryableFailure?: (
    effect: EffectOutbox.OrchestrationEffectV2,
    cause: unknown,
  ) => Effect.Effect<void, RestartPreparation.RestartPreparationWriteError>;
  readonly execute: (
    effect: EffectOutbox.OrchestrationEffectV2,
    options?: {
      readonly willRetry: boolean;
      readonly pendingSteerRefusals?: EffectOutbox.EffectOutboxV2Shape["pendingSteerRefusals"];
      readonly launchSlot?: LaunchSlot;
      readonly retainSteerBatchRestoration?: Effect.Effect<
        void,
        EffectOutbox.EffectOutboxError | EffectClaimLost
      >;
    },
  ) => Effect.Effect<void, OrchestrationEffectExecutionError>;
}

export class OrchestrationEffectExecutorV2 extends Context.Service<
  OrchestrationEffectExecutorV2,
  OrchestrationEffectExecutorV2Shape
>()("t3/orchestration-v2/EffectWorker/OrchestrationEffectExecutorV2") {}

export const layerExecutor: Layer.Layer<
  OrchestrationEffectExecutorV2,
  never,
  | ProviderSessionManager.ProviderSessionManagerV2
  | ProjectionStore.ProjectionStoreV2
  | CommandReceiptStore.CommandReceiptStoreV2
  | RestartPreparation.RestartPreparation
  | RunFinalizationService.RunFinalizationService
  | CheckpointRollbackService.CheckpointRollbackServiceV2
  | ProviderTurnControlService.ProviderTurnControlServiceV2
  | ProviderTurnStartService.ProviderTurnStartServiceV2
  | RuntimeRequestService.RuntimeRequestServiceV2
  | ThreadTitleRegenerationService.ThreadTitleRegenerationService
  | ThreadManagementService.ThreadManagementService
  | ProjectionMaintenance.ProjectionMaintenanceV2
  | ServerSettings.ServerSettingsService
> = Layer.effect(
  OrchestrationEffectExecutorV2,
  Effect.gen(function* () {
    const runFinalization = yield* RunFinalizationService.RunFinalizationService;
    const resourceCleanup = yield* ResourceCleanupService.ResourceCleanupService;
    const database = yield* Effect.serviceOption(SqlClient.SqlClient);
    const wakeSteerOutcomes = Option.map(database, makeWakeSteerOutcomes);
    const wakeSettlementScope = yield* Effect.scope;
    const discardedSteerBatches = Option.getOrUndefined(
      Option.map(database, (sql) => makeDiscardedSteerBatchStore(sql)),
    );
    const legacyStorage = Option.isSome(database) ? LegacyStorage.make(database.value) : undefined;
    const checkpointRollback = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const commandReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const restartPreparation = yield* RestartPreparation.RestartPreparation;
    const providerTurnControl = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
    const providerTurnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
    const runtimeRequests = yield* RuntimeRequestService.RuntimeRequestServiceV2;
    const threadTitleRegeneration =
      yield* ThreadTitleRegenerationService.ThreadTitleRegenerationService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    // Jones: only the first claim of a start knows that no earlier try reached the agent.
    const unsentStart = (effect: EffectOutbox.OrchestrationEffectV2, runId: RunId) => ({
      threadId: effect.threadId,
      runId,
      neverTried: effect.attemptCount === 1 && !isRecoveryStartReplacement(effect),
    });
    const startRun = (
      effect: EffectOutbox.OrchestrationEffectV2,
      runId: RunId,
      willRetry: boolean,
      launchSlot?: LaunchSlot,
    ) =>
      providerTurnStart.start({ ...unsentStart(effect, runId), willRetry, launchSlot }).pipe(
        Effect.catchCauseIf(
          (cause) =>
            !willRetry &&
            !isRecoveryStartReplacement(effect) &&
            !Cause.hasInterruptsOnly(cause) &&
            findEffectClaimLost(cause) === undefined &&
            findProviderControlOutcomeUnknown(cause) === undefined,
          (cause) =>
            Effect.logWarning(
              "Last run start attempt failed",
              { effectId: effect.id, effectType: effect.request.type, runId },
              cause,
            ).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
                  // A failed read cannot identify the attempt. Keep retry ownership
                  // rather than settling whichever attempt happens to be current.
                  if (
                    !ProviderTurnStartService.isProviderTurnStartError(failure) ||
                    failure.attemptId === undefined ||
                    failure.rootNodeId === undefined
                  ) {
                    return Effect.failCause(cause);
                  }
                  return providerTurnStart.failStartingRun({
                    threadId: effect.threadId,
                    runId,
                    attemptId: failure.attemptId,
                    rootNodeId: failure.rootNodeId,
                    cause,
                  });
                }),
              ),
            ),
        ),
      );
    const withStartFailure = Effect.fn("EffectWorker.withStartFailure")(function* <A, E, R>(
      effect: EffectOutbox.OrchestrationEffectV2,
      operation: Effect.Effect<A, E, R>,
    ) {
      const claim = yield* Effect.serviceOption(CurrentEffectClaim);
      if (
        effect.request.type !== "provider-turn.start" ||
        (effect.nativeCreationExecutionReference === undefined &&
          (Option.isNone(claim) || !claim.value.nativeCustody))
      )
        return yield* operation;
      if (providerTurnStart.captureStartFailure === undefined)
        return yield* new ProviderTurnStartService.ProviderTurnStartError({
          runId: effect.request.runId,
          cause: "Prepared run failure owner is unavailable.",
        });
      // Capture before native validation/issue; a later projection may belong to a successor.
      const recordFailure = yield* providerTurnStart.captureStartFailure({
        threadId: effect.threadId,
        runId: effect.request.runId,
      });
      return yield* Effect.onExit(operation, (exit) => {
        if (Exit.isSuccess(exit)) return Effect.void;
        const cause = exit.cause;
        return Effect.gen(function* () {
          if (
            effect.nativeCreationExecutionReference !== undefined ||
            findEffectClaimLost(cause) !== undefined ||
            findProviderControlOutcomeUnknown(cause) !== undefined ||
            (Option.isSome(claim) && (yield* claim.value.hasLost))
          )
            yield* recordFailure(cause);
        });
      });
    });
    return OrchestrationEffectExecutorV2.of({
      recordNonRetryableFailure: restartPreparation.recordSteerFailure,
      execute: Effect.fn("OrchestrationEffectExecutorV2.execute")(function (effect, options) {
        if (effect.nativeCreationExecutionReference !== undefined) {
          return withStartFailure(effect, executeNativeProviderEffect(effect)).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause,
                }),
            ),
          );
        }
        const willRetry = options?.willRetry ?? false;
        switch (effect.request.type) {
          case "provider-runtime.continue": {
            const sourceRunId = effect.request.sourceRunId;
            return continueRestartedRun({
              ...(Option.isSome(database)
                ? { refusedStarts: makeRefusedStarts(database.value).read(effect.threadId) }
                : {}),
              threadId: effect.threadId,
              sourceRunId,
              ...(effect.request.processLossCount === undefined
                ? {}
                : { processLossCount: effect.request.processLossCount }),
              ...(effect.request.unheldQueuedRunIds === undefined
                ? {}
                : { unheldQueuedRunIds: effect.request.unheldQueuedRunIds }),
              ...(effect.request.cause === undefined ? {} : { cause: effect.request.cause }),
              ...(effect.request.continueWithoutPreference === undefined
                ? {}
                : { continueWithoutPreference: effect.request.continueWithoutPreference }),
            }).pipe(
              Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
              Effect.provideService(ServerSettings.ServerSettingsService, settings),
              Effect.tapError(() =>
                willRetry
                  ? Effect.void
                  : threads.recoverDelegatedTask(effect.threadId, { sourceRunId }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-session.detach": {
            const request = effect.request;
            if (request.runtimeStopCommandId !== undefined) {
              const runtimeStopCommandId = request.runtimeStopCommandId;
              return Effect.gen(function* () {
                const owner = yield* Effect.serviceOption(RuntimeStop.CurrentRuntimeStop);
                if (Option.isNone(owner))
                  return yield* new RuntimeStopStore.RuntimeStopError({
                    reason: "captured_runtime_stop_owner_unavailable",
                  });
                yield* owner.value.execute(runtimeStopCommandId);
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: request.type,
                      cause,
                    }),
                ),
              );
            }
            const detach = isAccountTransferDetach(effect, commandReceipts).pipe(
              Effect.flatMap((retireOnAccountTransfer) =>
                providerSessions.detach({
                  providerSessionId: request.providerSessionId,
                  threadId: effect.threadId,
                  ...(request.detail === undefined ? {} : { detail: request.detail }),
                  ...(request.revokeMcpCredential === undefined
                    ? {}
                    : { revokeMcpCredential: request.revokeMcpCredential }),
                  ...(retireOnAccountTransfer ? { retireOnAccountTransfer: true as const } : {}),
                  ...(request.handoffProviderThread === undefined
                    ? {}
                    : { handoffProviderThread: request.handoffProviderThread }),
                }),
              ),
              Effect.provideServiceEffect(
                CurrentTransferSource,
                readTransferSource(effect, commandReceipts, database),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: request.type,
                    cause,
                  }),
              ),
            );
            const { handoffRunId } = request;
            if (handoffRunId === undefined) return detach;
            return Effect.gen(function* () {
              const run = yield* projectionStore.getRun(effect.threadId, handoffRunId);
              if (
                run?.status !== "starting" ||
                run.activeAttemptId == null ||
                run.rootNodeId == null
              )
                return;
              const { activeAttemptId: attemptId, rootNodeId } = run;
              yield* detach.pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Provider handoff could not release the source", {
                    runId: handoffRunId,
                    cause,
                  }).pipe(
                    Effect.andThen(
                      providerTurnStart.failStartingRun({
                        threadId: effect.threadId,
                        runId: handoffRunId,
                        attemptId,
                        rootNodeId,
                        message:
                          "The previous provider did not confirm releasing this conversation.",
                        cause,
                        neverTried: effect.attemptCount === 1,
                      }),
                    ),
                  ),
                ),
              );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-session.apply-model-selection":
            return providerTurnControl
              .applyModelSelection({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                providerThreadId: effect.request.providerThreadId,
                modelSelection: effect.request.modelSelection,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-session.apply-thread-title":
            return providerTurnControl
              .applyThreadTitle({ threadId: effect.threadId, title: effect.request.title })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "provider-turn.start":
            return withStartFailure(
              effect,
              startRun(effect, effect.request.runId, willRetry, options?.launchSlot),
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "provider-turn.interrupt-owned": {
            const request = effect.request;
            return Effect.gen(function* () {
              const receipt = yield* commandReceipts.getByCommandId(effect.commandId);
              if (
                Option.isNone(receipt) ||
                receipt.value.status !== "accepted" ||
                receipt.value.commandType !== TASK_OWNED_STOP_RECEIPT ||
                receipt.value.threadId !== effect.threadId
              )
                return yield* Effect.fail("The task-owned Stop receipt is unavailable.");
              yield* providerTurnControl.interrupt({
                threadId: effect.threadId,
                providerSessionId: request.providerSessionId,
                providerThreadId: request.providerThreadId,
                providerTurnId: request.providerTurnId,
                committedStop: true,
                owned: {
                  runId: request.runId,
                  attemptId: request.attemptId,
                  ...(request.backgroundTaskId === undefined
                    ? {}
                    : { backgroundTaskId: request.backgroundTaskId }),
                },
              });
              if (request.backgroundTaskId !== undefined) return;
              yield* threads.dispatch({
                type: "thread.background-work.settle",
                commandId: CommandId.make(`${effect.id}:run-settled`),
                threadId: effect.threadId,
                providerThreadId: request.providerThreadId,
                providerTurnId: request.providerTurnId,
                runOnly: true,
              });
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-turn.interrupt": {
            const request = effect.request;
            return commandReceipts.getByCommandId(effect.commandId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: request.type,
                    cause,
                  }),
              ),
              Effect.flatMap((receipt) => {
                if (
                  request.subagent === undefined &&
                  Option.isSome(receipt) &&
                  receipt.value.commandType === "thread.metadata.update"
                ) {
                  return Effect.gen(function* () {
                    const controlScope = yield* Scope.Scope;
                    const settleHandoff = providerSessions.settleHandoff;
                    if (settleHandoff === undefined)
                      return yield* new ProviderSessionManager.ProviderSessionLookupError({
                        providerSessionId: request.providerSessionId,
                        cause: "Handoff settlement ownership is unavailable.",
                      });
                    const live = yield* providerSessions.get(request.providerSessionId, {
                      touchActivity: false,
                      controlScope,
                    });
                    if (Option.isNone(live)) return;
                    yield* providerTurnControl.interrupt({
                      threadId: effect.threadId,
                      providerSessionId: request.providerSessionId,
                      providerThreadId: request.providerThreadId,
                      providerTurnId: request.providerTurnId,
                    });
                    yield* settleHandoff({
                      runtime: live.value,
                      threadId: effect.threadId,
                      providerThreadId: request.providerThreadId,
                      providerTurnId: request.providerTurnId,
                      settle: threads.dispatch({
                        type: "thread.background-work.settle",
                        commandId: CommandId.make(`${effect.id}:background-work-settled`),
                        threadId: effect.threadId,
                        providerThreadId: request.providerThreadId,
                        providerTurnId: request.providerTurnId,
                      }),
                    });
                  }).pipe(
                    Effect.scoped,
                    Effect.mapError(
                      (cause) =>
                        new OrchestrationEffectExecutionError({
                          effectId: effect.id,
                          effectType: request.type,
                          cause,
                        }),
                    ),
                  );
                }
                // Jones: a failed interrupt of an idle adapter's turn still settles that turn's run.
                const settleIdleRun =
                  request.subagent !== undefined
                    ? Effect.void
                    : settleRunOfIdleTurn({
                        session: providerSessions.get(request.providerSessionId, {
                          touchActivity: false,
                        }),
                        providerTurnId: request.providerTurnId,
                        settleRun: Effect.suspend(() =>
                          threads.dispatch({
                            type: "thread.background-work.settle",
                            commandId: CommandId.make(`${effect.id}:idle-run-settled`),
                            threadId: effect.threadId,
                            providerThreadId: request.providerThreadId,
                            providerTurnId: request.providerTurnId,
                            runOnly: true,
                          }),
                        ),
                      }).pipe(Effect.ignore);
                const committedStop =
                  request.subagent === undefined &&
                  Option.isSome(receipt) &&
                  receipt.value.status === "accepted" &&
                  receipt.value.threadId === effect.threadId &&
                  (receipt.value.commandType === "run.interrupt" ||
                    receipt.value.commandType === "thread.stop");
                return providerTurnControl
                  .interrupt({
                    threadId: effect.threadId,
                    providerSessionId: request.providerSessionId,
                    providerThreadId: request.providerThreadId,
                    providerTurnId: request.providerTurnId,
                    ...(committedStop ? { committedStop: true } : {}),
                    ...(request.subagent === undefined
                      ? {}
                      : {
                          subagent: {
                            ...request.subagent,
                            requestedAt: DateTime.makeUnsafe(effect.createdAt),
                          },
                        }),
                  })
                  .pipe(
                    Effect.tapError((cause) =>
                      request.subagent === undefined
                        ? Effect.void
                        : Effect.logWarning("orchestration-v2.subagent-stop-failed", {
                            effectId: effect.id,
                            cause,
                          }),
                    ),
                    Effect.map((outcome) => ({ unresponsive: false, outcome }) as const),
                    // Settling here would end the run while the agent may still be running; the
                    // user decides with Force stop instead.
                    Effect.catchIf(
                      (cause) => request.subagent === undefined && cause.unresponsive === true,
                      () => Effect.succeed({ unresponsive: true, outcome: undefined } as const),
                    ),
                    Effect.catchIf(
                      (cause) =>
                        request.subagent === undefined &&
                        findProviderControlOutcomeUnknown(cause) === undefined &&
                        isNonRetryableProviderTurnControlFailure(
                          request.type,
                          Cause.pretty(Cause.fail(cause)),
                        ),
                      () => Effect.succeed({ unresponsive: false, outcome: undefined } as const),
                    ),
                    // Jones: any other failed interrupt settles the run when the runtime reports the
                    // turn idle, then still fails so the effect keeps its retry or failure handling.
                    Effect.tapError(() => settleIdleRun),
                    Effect.andThen(({ unresponsive, outcome }) =>
                      unresponsive
                        ? threads.dispatch({
                            type: "thread.interrupt.unresponsive",
                            commandId: CommandId.make(`${effect.id}:unresponsive`),
                            threadId: effect.threadId,
                            providerThreadId: request.providerThreadId,
                            providerTurnId: request.providerTurnId,
                          })
                        : request.subagent !== undefined && outcome === undefined
                          ? Effect.void
                          : threads.dispatch({
                              type: "thread.background-work.settle",
                              commandId: CommandId.make(`${effect.id}:background-work-settled`),
                              ...(request.subagent === undefined || outcome === undefined
                                ? {}
                                : {
                                    subagent: {
                                      id: request.subagent.id,
                                      stoppedAt: DateTime.makeUnsafe(effect.createdAt),
                                      outcome,
                                    },
                                  }),
                              threadId: effect.threadId,
                              providerThreadId: request.providerThreadId,
                              providerTurnId: request.providerTurnId,
                              ...(request.keepDelegatedTasks === undefined
                                ? {}
                                : { keepDelegatedTasks: request.keepDelegatedTasks }),
                            }),
                    ),
                    Effect.mapError(
                      (cause) =>
                        new OrchestrationEffectExecutionError({
                          effectId: effect.id,
                          effectType: request.type,
                          cause,
                        }),
                    ),
                  );
              }),
            );
          }
          case "provider-turn.steer-batch":
          case "provider-turn.steer": {
            const request = effect.request;
            return Effect.gen(function* () {
              const restoreBatch = Effect.gen(function* () {
                if (request.type !== "provider-turn.steer-batch") return;
                if (effect.lastError?.startsWith(restoreSteerBatchRetry) !== true) {
                  yield* options?.retainSteerBatchRestoration ?? Effect.void;
                }
                const receiptId = steerBatchRestoreReceiptId(effect);
                const receipt = yield* commandReceipts.getByCommandId(receiptId);
                const records = yield* threads.getThreadRecords(
                  effect.threadId,
                  ["messages", "runs", "attempts", "providerTurns"],
                  {
                    messageIds: request.messageIds,
                    providerTurnIds: [request.providerTurnId],
                  },
                );
                const replay = Option.exists(
                  receipt,
                  (recorded) =>
                    recorded.threadId === effect.threadId &&
                    recorded.commandType === "message.dispatch" &&
                    recorded.status === "accepted",
                );
                const followUps = planSteerBatchFollowUps(effect, request, records, replay);
                const [head, ...tail] = followUps;
                if (head !== undefined) {
                  yield* threads
                    .dispatch(head)
                    .pipe(
                      Effect.provideService(SteerBatchFollowUps, tail),
                      Effect.provideService(
                        SteerBatchQueuePredecessors,
                        request.steerFollowUpQueuePredecessors,
                      ),
                      Effect.provideService(
                        HoldRecoveredSteer,
                        decideSteerDelivery(
                          "not-offered",
                          effect.lastError?.startsWith(restoreSteerBatchAfterProcessLoss) === true
                            ? "exited"
                            : "completed",
                        ) === "hold",
                      ),
                    );
                }
              }).pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) => new SteerBatchRestoreError({ cause }),
                ),
              );
              // A retry of queue restoration has no authority to steer again.
              if (
                request.type === "provider-turn.steer-batch" &&
                effect.lastError?.startsWith(restoreSteerBatchRetry) === true
              ) {
                return yield* restoreBatch;
              }
              // Read notification identity before sending; a later read failure cannot
              // turn a delivered or unknown notification into a retryable send.
              const records =
                request.type === "provider-turn.steer"
                  ? yield* threads.getThreadRecords(effect.threadId, ["messages"], {
                      messageIds: [request.messageId],
                    })
                  : undefined;
              const steerMessage = records?.messages.find(
                (message) => message.id === request.messageId,
              );
              // Jones: a launch completion's steer receipt reports whether it was read, so a
              // failed steer retries like an ordinary one instead of ending as unknown delivery.
              const notificationMessage =
                steerMessage?.notification === undefined || isLaunchCompletion(steerMessage)
                  ? undefined
                  : steerMessage;
              const delegatedWake = steerMessage?.delegatedCompletion !== undefined;
              const retryWakeReceipt = <A, E>(receipt: Effect.Effect<A, E>) =>
                receipt.pipe(
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    (cause) => new SteerDeliveryReceiptError({ cause }),
                  ),
                  Effect.retry({ times: 2 }),
                  Effect.asVoid,
                );
              const persistWakeOutcome = (
                outcome: "accepted" | "refused" | "legacy",
                nativeOfferId: string,
              ) =>
                Option.isSome(wakeSteerOutcomes)
                  ? retryWakeReceipt(wakeSteerOutcomes.value.record(effect, outcome, nativeOfferId))
                  : Effect.void;
              const settleWake = () =>
                retryWakeReceipt(
                  threads.dispatch({
                    type: "notification.delivery.record",
                    commandId: wakeSteerSettlementId(effect.id),
                    threadId: effect.threadId,
                    messageId: request.messageId,
                    steerEffectId: effect.id,
                  }),
                );
              // Jones: a steer the provider refused is saved first and never offered again. Its
              // pending item is restored in order when the run ends, unless the agent read it.
              // The provider's reader can call this, so a save that fails is repeated outside it,
              // and the effect stays unsettled until the refusal is saved.
              let unsavedRefusal: Fiber.Fiber<void, SteerDeliveryReceiptError> | undefined;
              const saveRefusal = (nativeOfferId: string) => {
                const release = options?.pendingSteerRefusals?.remember(effect, nativeOfferId);
                const save =
                  discardedSteerBatches?.record(effect, nativeOfferId).pipe(Effect.asVoid) ??
                  Effect.void;
                return save.pipe(
                  Effect.retry({ times: 2 }),
                  Effect.catch((cause) =>
                    Effect.logWarning("Could not record a refused steer; trying again", {
                      effectId: effect.id,
                      cause,
                    }).pipe(
                      Effect.andThen(
                        save.pipe(
                          Effect.retry({ schedule: Schedule.spaced("1 second"), times: 600 }),
                          // Ends the effect without another offer; recovery then reports it.
                          Effect.mapError(
                            (error) => new SteerDeliveryReceiptError({ cause: error }),
                          ),
                          Effect.ensuring(Effect.sync(() => release?.())),
                          Effect.forkIn(wakeSettlementScope),
                        ),
                      ),
                      Effect.tap((fiber) => Effect.sync(() => (unsavedRefusal = fiber))),
                      Effect.asVoid,
                    ),
                  ),
                  Effect.ensuring(
                    Effect.sync(() => {
                      if (unsavedRefusal === undefined) release?.();
                    }),
                  ),
                );
              };
              const refusalSaved = Effect.suspend(() =>
                unsavedRefusal === undefined ? Effect.void : Fiber.join(unsavedRefusal),
              );
              const saveUnconfirmed = (offer = unconfirmedSteer) =>
                discardedSteerBatches?.recordUncertainty(effect, offer) ?? Effect.succeed(false);
              // The terminal may have been processed while the adapter was sending. Recheck
              // outside the provider callback, which must never wait on the thread lock.
              const reconcileUnconfirmed = Effect.suspend(() =>
                threads.reconcileUnconfirmedSteer(effect.threadId, request.messageId),
              );
              // A native refusal can race a read or a terminal. Use the same journal and
              // outcome check as run settlement, including when retrying a saved refusal.
              const settleRefusal = refusalSaved.pipe(Effect.andThen(reconcileUnconfirmed));
              const refusedOffer = yield* (
                discardedSteerBatches?.refusedBefore(effect) ?? Effect.undefined
              );
              if (refusedOffer !== undefined) {
                // The end of the run reports an unclear offer; sending it again could repeat it.
                if (refusedOffer === unconfirmedSteer || refusedOffer === unreportedSteer)
                  return yield* saveUnconfirmed(refusedOffer).pipe(
                    Effect.andThen(reconcileUnconfirmed),
                  );
                yield* saveRefusal(refusedOffer);
                return yield* settleRefusal;
              }
              let refused = false;
              let unconfirmed = false;
              const sent = yield* providerTurnControl
                .steer({
                  threadId: effect.threadId,
                  providerSessionId: request.providerSessionId,
                  providerThreadId: request.providerThreadId,
                  providerTurnId: request.providerTurnId,
                  messageId: request.messageId,
                  ...(effect.attemptCount > 1 ? { retry: true } : {}),
                  onRefused: (nativeOfferId) =>
                    Effect.suspend(() => {
                      refused = true;
                      return saveRefusal(nativeOfferId);
                    }),
                  onUnconfirmed: saveUnconfirmed().pipe(
                    Effect.tap((saved) => Effect.sync(() => void (unconfirmed = saved))),
                  ),
                  ...(delegatedWake
                    ? {
                        onNativeSteerOutcome: (
                          outcome: "accepted" | "refused",
                          nativeOfferId: string,
                        ) =>
                          persistWakeOutcome(outcome, nativeOfferId).pipe(
                            // Store evidence before the producer can emit a terminal.
                            // Dispatch takes the app thread lock, which can wait on this producer.
                            Effect.andThen(
                              outcome === "accepted"
                                ? settleWake().pipe(
                                    Effect.catch((cause) =>
                                      Effect.logWarning("Failed to settle a delegated wake", {
                                        effectId: effect.id,
                                        cause,
                                      }),
                                    ),
                                    Effect.forkIn(wakeSettlementScope),
                                    Effect.asVoid,
                                  )
                                : Effect.void,
                            ),
                            Effect.catch((cause) =>
                              Effect.logWarning("Failed to record a delegated wake outcome", {
                                effectId: effect.id,
                                cause,
                              }),
                            ),
                          ),
                      }
                    : {}),
                  ...(request.modelSelection === undefined
                    ? {}
                    : { modelSelection: request.modelSelection }),
                  ...(request.type === "provider-turn.steer-batch"
                    ? { messageIds: request.messageIds }
                    : {}),
                })
                .pipe(
                  Effect.catch((error) =>
                    Effect.gen(function* () {
                      if (refused) return yield* settleRefusal;
                      if (unconfirmed) {
                        yield* reconcileUnconfirmed;
                        return yield* new SteerDeliveryReceiptError({ cause: error });
                      }
                      const steerFailure = findSteerFailure(error);
                      const steerDeclined =
                        ("steerDeclined" in error && error.steerDeclined === true) ||
                        (steerMessage?.notification === undefined &&
                          steerFailure?._tag === "SteerNotDispatched");
                      if (steerDeclined && request.type === "provider-turn.steer" && !delegatedWake)
                        yield* saveRefusal(unofferedSteer).pipe(Effect.andThen(refusalSaved));
                      const turnCompleted =
                        "turnCompleted" in error && error.turnCompleted === true;
                      if (delegatedWake) {
                        if (
                          steerDeclined ||
                          isGoalNotificationNotDelivered(error) ||
                          steerFailure?._tag === "SteerNotDispatched"
                        ) {
                          yield* persistWakeOutcome("refused", `local-refusal:${effect.id}`);
                          const wake = steerMessage;
                          if (wake?.delegatedCompletion === undefined || wake.runId === null)
                            return;
                          yield* threads
                            .dispatch({
                              type: "message.dispatch",
                              commandId: wakeSteerRedeliveryId(effect.id),
                              threadId: effect.threadId,
                              messageId: request.messageId,
                              steerFollowUpOfRunId: wake.runId,
                              text: wake.text,
                              attachments: wake.attachments,
                              dispatchMode: { type: "queue_after_active" },
                              createdBy: wake.createdBy,
                              creationSource: wake.creationSource,
                              delegatedCompletion: wake.delegatedCompletion,
                            })
                            .pipe(
                              Effect.mapError(
                                (cause) => new GoalNotificationDeliveryUnknown({ cause }),
                              ),
                            );
                          return;
                        }
                        return yield* new GoalNotificationDeliveryUnknown({ cause: error });
                      }
                      const uncertain =
                        "steerUncertain" in error ? error.steerUncertain : undefined;
                      if (
                        steerMessage?.notification === undefined &&
                        (uncertain !== undefined || steerFailure?._tag === "SteerOutcomeUnknown")
                      ) {
                        yield* saveUnconfirmed(uncertain);
                        yield* reconcileUnconfirmed;
                        return yield* new SteerDeliveryReceiptError({ cause: error });
                      }
                      // Nothing was sent, and nothing else puts a batch back.
                      if (
                        !steerDeclined &&
                        steerFailure !== undefined &&
                        (steerFailure._tag === "SteerOutcomeUnknown" ||
                          request.type === "provider-turn.steer")
                      )
                        return yield* error;
                      if (isGoalNotificationDeliveryUnknown(error)) {
                        return yield* new GoalNotificationDeliveryUnknown({ cause: error });
                      }
                      if (
                        notificationMessage !== undefined &&
                        !turnCompleted &&
                        !steerDeclined &&
                        !isGoalNotificationNotDelivered(error)
                      ) {
                        return yield* new GoalNotificationDeliveryUnknown({ cause: error });
                      }
                      if (request.type === "provider-turn.steer-batch") {
                        // A last attempt that failed before the offer has nobody left to deliver it.
                        if (
                          !turnCompleted &&
                          !steerDeclined &&
                          steerFailure === undefined &&
                          willRetry
                        )
                          return yield* error;
                        return yield* restoreBatch;
                      }
                      const projection = yield* threads.getThreadRecords(
                        effect.threadId,
                        ["messages", "runs"],
                        { messageIds: [request.messageId] },
                      );
                      const messageId = request.messageId;
                      const message = projection.messages.find((item) => item.id === messageId);
                      const run = projection.runs.find((item) => item.id === message?.runId);
                      if (message === undefined || run === undefined) return yield* error;
                      if (
                        !turnCompleted &&
                        !steerDeclined &&
                        !isGoalNotificationNotDelivered(error)
                      ) {
                        return yield* message.notification === undefined ||
                        isLaunchCompletion(message)
                          ? error
                          : new GoalNotificationDeliveryUnknown({ cause: error });
                      }
                      // The end of the turn already requeued this steer as its own run.
                      if (run.userMessageId === message.id) return;
                      // Ordinary steers that the completed turn could not receive keep their
                      // original queue position and selection. The dispatcher checks the source
                      // run's Stop fence before moving the message to a successor.
                      const orderedFollowUp =
                        steerDeclined ||
                        (turnCompleted &&
                          message.notification === undefined &&
                          message.delegatedCompletion === undefined &&
                          request.steerFollowUpAfterRunOrdinal !== undefined);
                      const selection =
                        findPromotedSteerRun(projection.runs, message.id, run.id)?.modelSelection ??
                        request.modelSelection;
                      // Reuse the message identity and a stable command receipt so an outbox
                      // retry cannot append a duplicate message or start a second follow-up.
                      yield* threads
                        .dispatch({
                          type: "message.dispatch",
                          commandId: steerFollowUpReceiptId(effect),
                          threadId: effect.threadId,
                          messageId: message.id,
                          ...(orderedFollowUp ? { steerFollowUpOfRunId: run.id } : {}),
                          ...(orderedFollowUp && request.steerFollowUpAfterRunOrdinal !== undefined
                            ? { steerFollowUpAfterRunOrdinal: request.steerFollowUpAfterRunOrdinal }
                            : {}),
                          text: message.text,
                          ...(message.context ? { context: message.context } : {}),
                          attachments: message.attachments,
                          // A delegated-task question is a new turn on the thread's selection;
                          // other notifications stay on the run they were meant to reach.
                          ...(orderedFollowUp &&
                          selection !== undefined &&
                          message.followsThreadSelection !== true
                            ? { modelSelection: selection }
                            : message.delegatedCompletion === undefined &&
                                (message.notification === undefined ||
                                  message.notification.source.kind === "delegated_task")
                              ? {}
                              : { modelSelection: run.modelSelection }),
                          dispatchMode: {
                            type:
                              message.delegatedCompletion === undefined &&
                              message.notification === undefined &&
                              !orderedFollowUp
                                ? "start_immediately"
                                : "queue_after_active",
                          },
                          createdBy: message.createdBy,
                          creationSource: message.creationSource,
                          ...(message.delegatedCompletion === undefined
                            ? {}
                            : { delegatedCompletion: message.delegatedCompletion }),
                          ...(message.notification === undefined
                            ? {}
                            : { notification: message.notification }),
                          ...(message.scheduledTaskId === undefined
                            ? {}
                            : { scheduledTaskId: message.scheduledTaskId }),
                          ...(message.senderThreadId === undefined
                            ? {}
                            : { senderThreadId: message.senderThreadId }),
                          ...(message.linkedSender === undefined
                            ? {}
                            : { linkedSender: message.linkedSender }),
                        })
                        .pipe(
                          Effect.provideService(SteerFollowUpQueuePlacement, request),
                          // Once the instance is off, the completed turn has no further retry target.
                          // Retain it as the result instead of spending the outbox's bounded retries on a permanent refusal.
                          Effect.catchTags({
                            ThreadManagementProviderInstanceDisabledError: (disabledError) =>
                              Effect.logInfo(
                                "orchestration-v2.effect-worker.steer-follow-up-disabled",
                                {
                                  threadId: effect.threadId,
                                  messageId: message.id,
                                  projectId: disabledError.projectId,
                                  instanceId: disabledError.instanceId,
                                },
                              ),
                          }),
                        );
                    }).pipe(Effect.as("handled_locally" as const)),
                  ),
                  Effect.catchCauseIf(
                    (cause) => delegatedWake && Cause.hasDies(cause),
                    (cause) => new GoalNotificationDeliveryUnknown({ cause }),
                  ),
                );
              yield* refusalSaved;
              if (
                !delegatedWake ||
                sent === "handled_locally" ||
                sent === "obsolete" ||
                sent === "awaiting_native_delivery"
              )
                return;
              yield* persistWakeOutcome(
                sent === "provider_accepted" ? "accepted" : "legacy",
                request.providerTurnId,
              );
              yield* settleWake();
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-turn.restart": {
            const request = effect.request;
            return restartPreparation
              .run({
                effect: { ...effect, request },
                captureRetirement: (binding) =>
                  providerSessions.captureThreadRetirement?.(binding) ?? Effect.succeed(null),
                captureSource: captureExclusiveSource(providerSessions, request.providerSessionId),
                captureStop: (providerThread) =>
                  providerSessions
                    .get(request.providerSessionId)
                    .pipe(
                      Effect.flatMap((session) =>
                        Option.isSome(session) && session.value.captureRuntimeStop !== undefined
                          ? session.value.captureRuntimeStop(providerThread)
                          : Effect.succeed(null),
                      ),
                    ),
                interrupt: providerTurnControl.interruptAndAwaitTerminal({
                  threadId: effect.threadId,
                  providerSessionId: request.providerSessionId,
                  providerThreadId: request.providerThreadId,
                  providerTurnId: request.providerTurnId,
                  interruptedAttemptId: request.interruptedAttemptId,
                  ...(request.sessionTransition?.type === "replace"
                    ? {
                        replacementProviderSessionId:
                          request.sessionTransition.replacementProviderSessionId,
                      }
                    : {}),
                }),
                detach:
                  request.sessionTransition === undefined
                    ? Effect.void
                    : providerSessions.detach({
                        providerSessionId: request.providerSessionId,
                        threadId: effect.threadId,
                        requireWriterRetirement: true,
                        providerThreadId: request.providerThreadId,
                        ...(request.sessionTransition.type === "replace"
                          ? {
                              replacementProviderSessionId:
                                request.sessionTransition.replacementProviderSessionId,
                            }
                          : {}),
                        detail:
                          request.sessionTransition.type === "replace"
                            ? "Selection change requires a provider session restart."
                            : "Provider thread handoff replaced this session binding.",
                      }),
                start: startRun(effect, request.runId, willRetry, options?.launchSlot),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: request.type,
                      cause,
                    }),
                ),
              );
          }
          case "runtime-request.respond": {
            const requestId = effect.request.requestId;
            return runtimeRequests
              .respond({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                requestId: effect.request.requestId,
                ...(effect.request.decision === undefined
                  ? {}
                  : { decision: effect.request.decision }),
                ...(effect.request.feedback === undefined
                  ? {}
                  : { feedback: effect.request.feedback }),
                ...(effect.request.answers === undefined
                  ? {}
                  : { answers: effect.request.answers }),
              })
              .pipe(
                Effect.tapCause((cause) =>
                  willRetry || Cause.hasInterruptsOnly(cause)
                    ? Effect.void
                    : reportLiveAnswerDeliveryFailure(threads.dispatch, {
                        commandId: effect.commandId,
                        threadId: effect.threadId,
                        requestId,
                      }).pipe(
                        Effect.catchCause((recordCause) =>
                          Effect.logWarning("Failed to record answer delivery failure", {
                            effectId: effect.id,
                            cause: recordCause,
                          }),
                        ),
                      ),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          }
          case "provider-thread.rollback": {
            const request = effect.request;
            return Effect.serviceOption(CurrentEffectClaim).pipe(
              Effect.flatMap((claim) => {
                const lost = () => new EffectClaimLost({ effectId: effect.id });
                const checkClaim = Option.isNone(claim)
                  ? Effect.fail(lost())
                  : claim.value.use((current) =>
                      sameOperationRequest(current, effect) ? Effect.void : Effect.fail(lost()),
                    );
                return checkpointRollback.execute(
                  {
                    threadId: effect.threadId,
                    requestId: effect.commandId,
                    requestedAt: DateTime.makeUnsafe(effect.createdAt),
                    providerThreadId: request.providerThreadId,
                    checkpointId: request.checkpointId,
                    scopeId: request.scopeId,
                    ...(request.restoreFiles === undefined
                      ? {}
                      : { restoreFiles: request.restoreFiles }),
                  },
                  checkClaim,
                );
              }),
              Effect.tapCause((cause) =>
                willRetry || Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : threads
                      .dispatch({
                        type: "checkpoint.rollback.fail",
                        commandId: CommandId.make(`${effect.commandId}:rollback-failed`),
                        threadId: effect.threadId,
                        requestId: effect.commandId,
                        message: Option.match(Cause.findErrorOption(cause), {
                          onNone: () => CheckpointRollbackService.ROLLBACK_FAILED_MESSAGE,
                          onSome: CheckpointRollbackService.rollbackFailureClientMessage,
                        }),
                      })
                      .pipe(
                        Effect.catchCause((recordCause) =>
                          Effect.logWarning("Failed to record rollback failure", {
                            effectId: effect.id,
                            cause: recordCause,
                          }),
                        ),
                      ),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "checkpoint.capture":
            return runFinalization
              .finalize({
                threadId: effect.threadId,
                runId: effect.request.runId,
                scopeId: effect.request.scopeId,
              })
              .pipe(
                // Completion bookkeeping must survive a missed live run update, including capture retries.
                Effect.andThen(
                  threads.recoverDelegatedTask(effect.threadId, {
                    completedRunId: effect.request.runId,
                  }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "scheduled-tasks.cleanup":
            return resourceCleanup.cleanupScheduledTasks(effect.threadId).pipe(
              Effect.andThen(
                // Private D omits the public terminal cleanup row. Its existing
                // scheduled cleanup retains the independent device-release duty.
                legacyStorage === undefined
                  ? Effect.void
                  : legacyStorage
                      .readLegacyReceipt(effect.commandId)
                      .pipe(
                        Effect.flatMap((stored) =>
                          stored?.domain === "legacy-delete" &&
                          stored.receipt.status === "accepted" &&
                          stored.receipt.threadId === effect.threadId
                            ? resourceCleanup.cleanupDevices(effect.threadId)
                            : Effect.void,
                        ),
                      ),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "terminal.cleanup":
            return Effect.partition(
              [
                resourceCleanup.cleanupTerminals(
                  effect.threadId,
                  effect.request.legacyOwnedControl,
                ),
                resourceCleanup.cleanupDevices(effect.threadId),
              ],
              (cleanup) => cleanup,
            ).pipe(
              Effect.flatMap(([, [failure]]) =>
                failure === undefined ? Effect.void : Effect.fail(failure),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "preview.cleanup":
            return resourceCleanup.cleanupPreviews(effect.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "attachment.cleanup": {
            const request = effect.request;
            return Effect.gen(function* () {
              // Another message or answer may share the file, or a stale queued edit may restore it.
              const referenced = new Set(
                request.skipReferenced
                  ? yield* projectionStore.getThreadAttachmentIds(effect.threadId, {
                      includeShownByLiveFork: true,
                    })
                  : [],
              );
              yield* resourceCleanup.cleanupAttachments(
                request.attachmentIds.filter((id) => !referenced.has(id)),
              );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "thread-content.purge":
            return projectionMaintenance.purgeDeletedThread(effect.threadId).pipe(
              Effect.asVoid,
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "thread-title.generate":
            return threadTitleRegeneration
              .execute({
                threadId: effect.threadId,
                requestId: effect.commandId,
                kind: effect.request.kind,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "delegated-tasks.stop-owned":
            return threads
              .stopDelegatedTasks({
                threadId: effect.threadId,
                commandId: effect.commandId,
                ownedTaskIds: effect.request.taskIds,
                rootStop: effect.request.rootStop,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
          case "delegated-tasks.stop":
            return threads
              .stopDelegatedTasks({
                acceptedStop: true,
                threadId: effect.threadId,
                commandId: effect.commandId,
                reason: effect.request.reason,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
              );
        }
      }),
    });
  }),
);

// A running effect blocks later work on its thread and its lease is never reclaimed in-process,
// so a stop that hangs must give up and fall through to the normal retry/fail path.
const DELEGATED_TASKS_STOP_TIMEOUT = Duration.seconds(30);

const boundExecution =
  (effect: EffectOutbox.OrchestrationEffectV2) =>
  (execution: Effect.Effect<void, OrchestrationEffectExecutionError>) =>
    effect.request.type === "delegated-tasks.stop" ||
    effect.request.type === "delegated-tasks.stop-owned"
      ? execution.pipe(
          Effect.timeoutOrElse({
            duration: DELEGATED_TASKS_STOP_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause: `Timed out after ${Duration.format(DELEGATED_TASKS_STOP_TIMEOUT)}.`,
                }),
              ),
          }),
        )
      : execution;

export class OrchestrationEffectWorkerError extends Schema.TaggedError<OrchestrationEffectWorkerError>()(
  "OrchestrationEffectWorkerError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isOrchestrationEffectWorkerError = Schema.is(OrchestrationEffectWorkerError);

const SQLITE_FULL = 13;

// Only the claiming worker settles its row, and a running row blocks every later effect on its
// thread until the server restarts. onError masks interruption, so retries must restore it.
const isOutboxError = Schema.is(EffectOutbox.EffectOutboxError);
const isLocked = ({ cause }: EffectOutbox.EffectOutboxError) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";
const isLockedOrFull = (error: EffectOutbox.EffectOutboxError) =>
  isLocked(error) ||
  (SqlError.isSqlError(error.cause) &&
    Predicate.hasProperty(error.cause.reason.cause, "errcode") &&
    error.cause.reason.cause.errcode === SQLITE_FULL);
const settlementRetrySchedule = Schedule.spaced(Duration.millis(100));
const retryWhile =
  (waitsOut: (error: EffectOutbox.EffectOutboxError) => boolean) =>
  <A, E, R>(settlement: Effect.Effect<A, E, R>) =>
    Effect.interruptible(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- an unsettled row blocks its thread until restart, so this waits out the lock or the full disk
      Effect.retry(settlement, {
        schedule: settlementRetrySchedule,
        while: (error) => isOutboxError(error) && waitsOut(error),
      }),
    );
const retryWhileLocked = retryWhile(isLocked);
const retryWhileLockedOrFull = retryWhile(isLockedOrFull);

type ClaimFilter = Omit<
  Parameters<EffectOutbox.EffectOutboxV2Shape["claimNext"]>[0],
  "workerId" | "trackStartDispatch" | "recoveryStartDenial"
>;

type WorkerRunFilter = ClaimFilter & {
  readonly launchSlot?: LaunchSlot | undefined;
  // Jones: host start admission caps concurrent worker launches in the turns lane.
  readonly maxConcurrentWorkerStarts?: number;
};

export interface OrchestrationEffectWorkerV2Shape {
  readonly awaitWork: (lane: EffectOutbox.EffectLane) => Effect.Effect<void>;
  readonly runOnce: (
    input?: Omit<WorkerRunFilter, "excludeRestartContinuations">,
  ) => Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  /** Jones compatibility: claims from any lane except title generation. */
  readonly runActionOnce: (
    input?: WorkerRunFilter,
  ) => Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly runUrgentOnce: (
    input?: WorkerRunFilter,
  ) => Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly nextActionClaimableAt: (
    input?: ClaimFilter,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, OrchestrationEffectWorkerError>;
  readonly nextUrgentClaimableAt: (
    input?: ClaimFilter,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, OrchestrationEffectWorkerError>;
  readonly runRecoveryOnce: Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly nextClaimableAt: (
    input?: EffectOutbox.ClaimOptions,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, OrchestrationEffectWorkerError>;
  readonly drain: (maxEffects?: number) => Effect.Effect<number, OrchestrationEffectWorkerError>;
}

export class OrchestrationEffectWorkerV2 extends Context.Service<
  OrchestrationEffectWorkerV2,
  OrchestrationEffectWorkerV2Shape
>()("t3/orchestration-v2/EffectWorker/OrchestrationEffectWorkerV2") {}

export interface OrchestrationEffectWorkerOptions {
  readonly workerId?: string;
  readonly maxAttempts?: number;
}

export const layerWithOptions = (
  options: OrchestrationEffectWorkerOptions = {},
): Layer.Layer<
  OrchestrationEffectWorkerV2,
  never,
  EffectOutbox.EffectOutboxV2 | OrchestrationEffectExecutorV2
> =>
  Layer.effect(
    OrchestrationEffectWorkerV2,
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const executor = yield* OrchestrationEffectExecutorV2;
      const hostAdmission = yield* HostStartAdmissionBroker.HostStartAdmissionBroker;
      const projectionStore = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2),
      );
      const recoveryStartDenial = Option.getOrUndefined(
        yield* Effect.serviceOption(RecoveryStartDenial),
      );
      const beginStartDispatch = outbox.startDispatch?.begin;
      const managedClaims = Option.isSome(yield* Effect.serviceOption(LifecycleConfiguration));
      const workerId = options.workerId ?? `orchestration-v2:${process.pid}`;
      const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
      const settleClaim = Effect.fn("EffectWorker.settleClaim")(function* <A, E, R>(
        captured: EffectOutbox.OrchestrationEffectV2,
        update: (claim: EffectOutbox.OrchestrationEffectV2) => Effect.Effect<A, E, R>,
        allowLost = false,
      ) {
        const current = yield* Effect.serviceOption(CurrentEffectClaim);
        return yield* Option.isNone(current)
          ? update(captured)
          : current.value.settle(update, allowLost);
      });
      const wasCancelled = (effectId: string) =>
        outbox.get(effectId).pipe(
          Effect.map(
            Option.match({
              onNone: () => false,
              onSome: (effect) => effect.status === "cancelled",
            }),
          ),
        );
      const requeueClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
        error = effect.request.type === "provider-turn.steer-batch" &&
        effect.lastError?.startsWith(restoreSteerBatchRetry) === true
          ? effect.lastError
          : `Worker failed before settling the claimed effect: ${Cause.pretty(cause)}`,
      ) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : settleClaim(effect, (claim) =>
              outbox.retry({
                effectId: effect.id,
                workerId,
                claim,
                error,
                delayMs: 0,
              }),
            ).pipe(
              retryWhileLockedOrFull,
              Effect.flatMap((requeued) =>
                requeued
                  ? Effect.logWarning("Requeued effect after unexpected worker failure", {
                      effectId: effect.id,
                      effectType: effect.request.type,
                    })
                  : Effect.logWarning("Could not requeue effect after worker lost its lease", {
                      effectId: effect.id,
                      effectType: effect.request.type,
                    }),
              ),
              Effect.catchCause((requeueCause) =>
                Effect.logError("Failed to requeue effect after unexpected worker failure", {
                  effectId: effect.id,
                  effectType: effect.request.type,
                  error: Cause.pretty(requeueCause),
                }),
              ),
            );
      const terminalizeClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        return settleClaim(
          effect,
          (claim) =>
            outbox.fail({
              effectId: effect.id,
              workerId,
              claim,
              error: `Worker failed to settle a process-bound effect after execution started: ${Cause.pretty(cause)}`,
            }),
          true,
        ).pipe(
          retryWhileLockedOrFull,
          Effect.flatMap((failed) =>
            failed
              ? Effect.logError("Terminalized process-bound effect after settlement failure", {
                  effectId: effect.id,
                  effectType: effect.request.type,
                })
              : Effect.logWarning(
                  "Could not terminalize process-bound effect after worker lost its lease",
                  {
                    effectId: effect.id,
                    effectType: effect.request.type,
                  },
                ),
          ),
          Effect.catchCause((failCause) =>
            Effect.logError("Failed to terminalize process-bound effect after settlement failure", {
              effectId: effect.id,
              effectType: effect.request.type,
              error: Cause.pretty(failCause),
            }),
          ),
        );
      };
      const recoverPostSuccessSettlement = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) =>
        EffectOutbox.REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS.some(
          (effectType) => effectType === effect.request.type,
        )
          ? requeueClaim(effect, cause)
          : terminalizeClaim(effect, cause);
      const settleFailedRecoveryStart = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) =>
        settleClaim(effect, (claim) =>
          outbox
            .fail({
              effectId: effect.id,
              workerId,
              claim,
              error: Cause.pretty(cause),
              ...(recoveryStartDenial === undefined ? {} : { recoveryStartDenial }),
            })
            .pipe(
              Effect.catchCauseIf(
                (settlementCause) => !Cause.hasInterruptsOnly(settlementCause),
                (settlementCause) =>
                  Effect.logWarning(
                    "Recovered start settlement will retry without starting a turn",
                    {
                      effectId: effect.id,
                      cause: Cause.pretty(settlementCause),
                    },
                  ).pipe(
                    Effect.andThen(
                      outbox.retry({
                        effectId: effect.id,
                        workerId,
                        claim,
                        error: pendingRecoveryStartSettlement,
                        delayMs: recoveryStartSettlementDelayMs,
                      }),
                    ),
                  ),
              ),
            ),
        ).pipe(retryWhileLocked);

      // The worker probes for work repeatedly, including when the outbox is empty.
      const runOnce = Effect.fnUntraced(
        function* (filter: WorkerRunFilter = {}) {
          const { maxConcurrentWorkerStarts, launchSlot, ...claimFilter } = filter;
          const claimExit = yield* Effect.exit(
            outbox.claimNext({
              workerId,
              ...claimFilter,
              ...(recoveryStartDenial === undefined ? {} : { recoveryStartDenial }),
              ...(beginStartDispatch === undefined ? {} : { trackStartDispatch: true }),
            }),
          );
          yield* increment(orchestrationEffectClaimsTotal, {
            result: Exit.isFailure(claimExit)
              ? "error"
              : Option.isNone(claimExit.value)
                ? "empty"
                : "claimed",
          });
          if (Exit.isFailure(claimExit)) return yield* Effect.failCause(claimExit.cause);
          const claimed = claimExit.value;
          if (Option.isNone(claimed)) {
            return false;
          }
          const effect = claimed.value;
          const singleAttempt = isRecoveryStartReplacement(effect);
          const observeCustody =
            effect.nativeCreationExecutionReference !== undefined ||
            (managedClaims &&
              (effect.request.type === "provider-turn.start" ||
                effect.request.type === "provider-turn.restart" ||
                effect.request.type === "provider-runtime.continue"));
          return yield* withActiveEffectClaim(outbox, effect, 10_000, observeCustody, (claim) =>
            Effect.gen(function* () {
              const claimedAt = DateTime.toEpochMillis(yield* DateTime.now);
              const availableAt = DateTime.toEpochMillis(DateTime.makeUnsafe(effect.availableAt));
              // Arm the process-local cancellation signal before re-reading durable
              // state. A cancellation that commits after the row read has begun can
              // then still win the execution race instead of falling into the gap
              // between the read and signal registration.
              const cancellation = outbox.awaitCancellation(effect.id).pipe(
                Effect.tap(() => claim.invalidate()),
                Effect.as("cancelled" as const),
              );
              let admissionRelease: Effect.Effect<void> = Effect.void;
              const cancelledBeforeExecution = yield* Effect.gen(function* () {
                const eligibleAt = Math.max(
                  DateTime.toEpochMillis(DateTime.makeUnsafe(effect.createdAt)),
                  availableAt,
                );
                yield* Metric.update(
                  Metric.withAttributes(
                    orchestrationEffectQueueWait,
                    metricAttributes({ effect_type: effect.request.type }),
                  ),
                  Duration.millis(Math.max(0, claimedAt - eligibleAt)),
                );
                if (
                  hostAdmission.enabled &&
                  (effect.request.type === "provider-turn.interrupt" ||
                    effect.request.type === "provider-turn.interrupt-owned" ||
                    effect.request.type === "delegated-tasks.stop" ||
                    effect.request.type === "delegated-tasks.stop-owned")
                ) {
                  yield* hostAdmission.cancelHeld({ threadId: effect.threadId });
                }
                if (
                  !singleAttempt &&
                  hostAdmission.enabled &&
                  outbox.deferForAdmission !== undefined
                ) {
                  if (yield* wasCancelled(effect.id)) {
                    yield* outbox.clearCancellation(effect.id);
                    return true;
                  }
                  const classification = yield* HostStartAdmissionBroker.classifyStartEffect(
                    effect,
                    projectionStore,
                  );
                  if (
                    classification.kind === "check" &&
                    (classification.lane === "worker_launch" ||
                      classification.lane === "scheduled_wake")
                  ) {
                    const decision = yield* hostAdmission.tryAdmit({
                      key: classification.key,
                      threadId: effect.threadId,
                      runId: classification.runId,
                      lane: classification.lane,
                      continuesWork: classification.continuesWork,
                      trackInFlight: true,
                      maxConcurrentWorkerStarts,
                      notifyCapacity: outbox.notifyAvailable(),
                    });
                    if (!decision.admitted) {
                      // A capacity wait belongs to this process. Keep the original durable
                      // priority on release and after recovery. Timed policy holds stay durable.
                      const deferAt = DateTime.makeUnsafe(
                        decision.capacityHold === undefined
                          ? Math.max(claimedAt + 50, decision.wakeAtMs)
                          : availableAt,
                      );
                      yield* settleClaim(effect, (current) =>
                        outbox.deferForAdmission!({
                          effectId: effect.id,
                          workerId,
                          availableAt: deferAt,
                          capacityHold: decision.capacityHold,
                          claim: current,
                        }),
                      ).pipe(retryWhileLocked);
                      return true;
                    }
                    admissionRelease = decision.release;
                  }
                }
                // Serialize the first ordinary start's entry with captured Stop. Keep the
                // cancellation race armed for work that has already crossed that boundary.
                const firstOrdinaryStart =
                  effect.request.type === "provider-turn.start" &&
                  effect.nativeCreationExecutionReference === undefined &&
                  effect.attemptCount === 1 &&
                  effect.payloadIdentity !== undefined;
                const canExecute =
                  firstOrdinaryStart && beginStartDispatch !== undefined
                    ? yield* beginStartDispatch(effect)
                    : !(yield* wasCancelled(effect.id));
                if (!canExecute) {
                  yield* admissionRelease;
                  admissionRelease = Effect.void;
                  yield* outbox.clearCancellation(effect.id);
                  return true;
                }
                return false;
              }).pipe(
                Effect.onError((cause) =>
                  admissionRelease.pipe(
                    Effect.andThen(
                      !singleAttempt
                        ? requeueClaim(effect, cause)
                        : Cause.hasInterruptsOnly(cause)
                          ? Effect.void
                          : settleFailedRecoveryStart(effect, cause).pipe(
                              Effect.asVoid,
                              Effect.catchCause((settlementCause) =>
                                Effect.logError("Could not retain recovered start settlement", {
                                  effectId: effect.id,
                                  cause: Cause.pretty(settlementCause),
                                }),
                              ),
                            ),
                    ),
                  ),
                ),
              );
              if (cancelledBeforeExecution) return true;

              const slot =
                launchSlot &&
                effect.request.type === "provider-turn.start" &&
                effect.attemptCount === 1 &&
                effect.commandId === `command:restart-resend:${effect.request.runId}`
                  ? {
                      ...launchSlot,
                      setResendWaiting: (waiting: boolean) =>
                        retryWhileLocked(
                          outbox.setResendWaiting({ effectId: effect.id, workerId, waiting }),
                        ),
                    }
                  : launchSlot;
              const execution = executor
                .execute(effect, {
                  willRetry: !singleAttempt && effect.attemptCount < maxAttempts,
                  pendingSteerRefusals: outbox.pendingSteerRefusals,
                  ...(slot && { launchSlot: slot }),
                  ...(effect.request.type === "provider-turn.steer-batch"
                    ? {
                        retainSteerBatchRestoration: settleClaim(effect, (current) =>
                          outbox.markSteerBatchRestoration(current),
                        ).pipe(
                          retryWhileLocked,
                          Effect.flatMap((marked) =>
                            marked ? Effect.void : new EffectClaimLost({ effectId: effect.id }),
                          ),
                        ),
                      }
                    : {}),
                })
                .pipe(
                  (execution) =>
                    withOriginalTransition(
                      `effect:${effect.id}`,
                      {
                        commandId: effect.commandId,
                        threadId: effect.threadId,
                        request: effect.request,
                      },
                      execution,
                    ),
                  (execution) =>
                    withOperation(
                      {
                        id: `effect:${effect.id}`,
                        kind: "effect",
                        threadId: effect.threadId,
                        boundaries: ["start", "resume", "recreate"],
                        sqlOnly: true,
                        check: claim.check.pipe(
                          Effect.mapError(
                            (cause) =>
                              new OrchestrationEffectWorkerError({
                                operation: "workspace-custody",
                                effectId: effect.id,
                                cause,
                              }),
                          ),
                        ),
                      },
                      execution,
                    ),
                  Effect.annotateSpans({
                    "orchestration.effect.claimed_at_ms": claimedAt,
                    "orchestration.effect.available_at_ms": availableAt,
                    "orchestration.effect.queue_wait_ms": Math.max(0, claimedAt - availableAt),
                  }),
                  boundExecution(effect),
                  (execution) => withRuntimeUseClaim(effect, workerId, execution),
                  Effect.as("executed" as const),
                );
              const exit = yield* Effect.exit(Effect.raceFirst(execution, cancellation)).pipe(
                Effect.ensuring(admissionRelease),
                Effect.ensuring(outbox.clearCancellation(effect.id)),
              );
              if (Exit.isSuccess(exit) && exit.value === "cancelled") {
                return true;
              }
              if (Exit.isSuccess(exit)) {
                return yield* Effect.gen(function* () {
                  const completed = yield* settleClaim(effect, (current) =>
                    outbox.succeed({ effectId: effect.id, workerId, claim: current }),
                  );
                  if (!completed) {
                    if (yield* wasCancelled(effect.id)) return true;
                    return yield* new OrchestrationEffectWorkerError({
                      operation: "complete",
                      effectId: effect.id,
                      cause: "The worker no longer owns the effect lease.",
                    });
                  }
                  return true;
                }).pipe(Effect.onError((cause) => recoverPostSuccessSettlement(effect, cause)));
              }

              const error = Cause.pretty(exit.cause);
              const custodyLost =
                (yield* claim.hasLost) || findEffectClaimLost(exit.cause) !== undefined;
              const controlOutcomeUnknown =
                findProviderControlOutcomeUnknown(exit.cause) !== undefined;
              const executionFailure = Cause.findErrorOption(exit.cause);
              const batchRestoreFailed = Option.exists(
                executionFailure,
                (failure) =>
                  isOrchestrationEffectExecutionError(failure) &&
                  isSteerBatchRestoreError(failure.cause),
              );
              const restoreError = batchRestoreFailed
                ? (effect.lastError?.startsWith(restoreSteerBatchAfterProcessLoss) === true
                    ? restoreSteerBatchAfterProcessLoss
                    : restoreSteerBatchRetry) + error
                : undefined;
              const terminalFailure =
                Option.exists(
                  executionFailure,
                  (failure) =>
                    isOrchestrationEffectExecutionError(failure) &&
                    isSteerDeliveryReceiptError(failure.cause),
                ) ||
                singleAttempt ||
                custodyLost ||
                controlOutcomeUnknown ||
                effect.nativeCreationExecutionReference !== undefined ||
                findSteerFailure(exit.cause) !== undefined ||
                RestartPreparation.findRestartPreparationFailure(exit.cause) !== undefined;
              const nonRetryable =
                !custodyLost &&
                !controlOutcomeUnknown &&
                isNonRetryableProviderTurnControlFailure(effect.request.type, error);
              if (effect.request.type !== "provider-runtime.continue") {
                yield* Effect.logWarning("Orchestration effect execution failed", {
                  effectId: effect.id,
                  effectType: effect.request.type,
                  attemptCount: effect.attemptCount,
                  nonRetryable,
                  error,
                });
              } else if (!Cause.hasInterruptsOnly(exit.cause)) {
                const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
                yield* Effect.logWarning("orchestration-v2.restart-continuation.failed", {
                  effectId: effect.id,
                  threadId: effect.threadId,
                  sourceRunId: effect.request.sourceRunId,
                  errorTag:
                    failure === undefined || !("cause" in failure) || failure.cause == null
                      ? causeErrorTag(exit.cause)
                      : errorTag(failure.cause),
                  attemptCount: effect.attemptCount,
                  willRetry: !singleAttempt && effect.attemptCount < maxAttempts,
                });
              }
              // A failed response after a notification send does not prove non-delivery.
              // Keep the durable message and failed outbox row for reconciliation, without replay.
              const notificationDeliveryUnknown =
                Option.isSome(executionFailure) &&
                isGoalNotificationDeliveryUnknown(executionFailure.value);
              const updated = nonRetryable
                ? yield* settleClaim(effect, (current) =>
                    outbox.succeed({ effectId: effect.id, workerId, claim: current }),
                  ).pipe(Effect.onError((cause) => terminalizeClaim(effect, cause)))
                : singleAttempt &&
                    !custodyLost &&
                    !controlOutcomeUnknown &&
                    !Cause.hasInterruptsOnly(exit.cause)
                  ? yield* settleFailedRecoveryStart(effect, exit.cause)
                  : notificationDeliveryUnknown ||
                      terminalFailure ||
                      (effect.attemptCount >= maxAttempts &&
                        (!ownsStartingRun(effect.request) || cannotSettleRun(exit.cause)))
                    ? yield* settleClaim(
                        effect,
                        (current) =>
                          outbox.fail({
                            effectId: effect.id,
                            workerId,
                            error: restoreError ?? error,
                            claim: current,
                          }),
                        true,
                      ).pipe(Effect.onError((cause) => terminalizeClaim(effect, cause)))
                    : yield* settleClaim(effect, (current) =>
                        outbox.retry({
                          effectId: effect.id,
                          workerId,
                          claim: current,
                          error: restoreError ?? error,
                          delayMs: Math.min(
                            30_000,
                            100 * 2 ** Math.max(0, effect.attemptCount - 1),
                          ),
                        }),
                      ).pipe(Effect.onError((cause) => requeueClaim(effect, cause, restoreError)));
              if (!updated) {
                if (yield* wasCancelled(effect.id)) return true;
                return yield* new OrchestrationEffectWorkerError({
                  operation: "reschedule",
                  effectId: effect.id,
                  cause: "The worker no longer owns the effect lease.",
                });
              }
              if (terminalFailure && executor.recordNonRetryableFailure !== undefined) {
                yield* executor.recordNonRetryableFailure(effect, exit.cause).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logError("Failed to record provider control explanation", {
                      effectId: effect.id,
                      cause,
                    }),
                  ),
                );
              }
              return true;
            }),
          ).pipe(Effect.ensuring(outbox.clearCancellation(effect.id)));
        },
        (effect, _filter?: WorkerRunFilter) =>
          effect.pipe(
            interactiveRead,
            Effect.mapError((cause) =>
              isOrchestrationEffectWorkerError(cause)
                ? cause
                : new OrchestrationEffectWorkerError({ operation: "run", cause }),
            ),
          ),
      );

      const nextClaimableAt = (input?: ClaimFilter) =>
        outbox.nextClaimableAt(input).pipe(
          interactiveRead,
          Effect.mapError(
            (cause) =>
              new OrchestrationEffectWorkerError({
                operation: "next-claimable",
                cause,
              }),
          ),
        );

      return OrchestrationEffectWorkerV2.of({
        awaitWork: outbox.awaitAvailable,
        runOnce,
        // Jones compatibility: the urgent reservation is upstream's control lane, and action
        // work is every lane except title generation.
        runActionOnce: Effect.fn("OrchestrationEffectWorkerV2.runActionOnce")(function* (
          input?: WorkerRunFilter,
        ) {
          for (const lane of ACTION_LANES) {
            if (yield* runOnce({ ...input, lane })) return true;
          }
          return false;
        }),
        runUrgentOnce: Effect.fn("OrchestrationEffectWorkerV2.runUrgentOnce")(
          (input?: WorkerRunFilter) => runOnce({ ...input, lane: "control" }),
        ),
        runRecoveryOnce: runOnce({ excludeRestartContinuations: true }),
        nextClaimableAt,
        nextActionClaimableAt: Effect.fn("OrchestrationEffectWorkerV2.nextActionClaimableAt")(
          function* (input?: ClaimFilter) {
            let earliest = Option.none<DateTime.Utc>();
            for (const lane of ACTION_LANES) {
              const next = yield* nextClaimableAt({ ...input, lane });
              if (
                Option.isSome(next) &&
                (Option.isNone(earliest) || DateTime.isLessThan(next.value, earliest.value))
              )
                earliest = next;
            }
            return earliest;
          },
        ),
        nextUrgentClaimableAt: Effect.fn("OrchestrationEffectWorkerV2.nextUrgentClaimableAt")(
          (input?: ClaimFilter) => nextClaimableAt({ ...input, lane: "control" }),
        ),
        drain: Effect.fn("EffectWorker.drain")(function* (maxEffects = Number.MAX_SAFE_INTEGER) {
          let completed = 0;
          while (completed < maxEffects && (yield* runOnce())) {
            completed += 1;
          }
          return completed;
        }),
      });
    }),
  );

export const layer = layerWithOptions();

const ACTION_LANES = [
  "control",
  "turns",
  "housekeeping",
] as const satisfies ReadonlyArray<EffectOutbox.EffectLane>;

export interface OrchestrationEffectLaneOptions {
  readonly concurrency: number;
  readonly hardCap: number;
  readonly slotWait: Duration.Duration;
}

export interface OrchestrationEffectDaemonOptions {
  /** Jones compatibility: caps every lane's worker count (each lane keeps at least one). */
  readonly concurrency?: number;
  readonly livenessPollIntervalMs?: number;
  readonly lanes?: Partial<
    Record<EffectOutbox.EffectLane, Partial<OrchestrationEffectLaneOptions>>
  >;
}

const DEFAULT_EFFECT_LANE_OPTIONS: Record<EffectOutbox.EffectLane, OrchestrationEffectLaneOptions> =
  {
    control: { concurrency: 8, hardCap: 16, slotWait: Duration.seconds(30) },
    // A provider request can hang indefinitely; release the soft slot sooner while the hard
    // cap bounds this lane's in-flight executions.
    turns: { concurrency: 20, hardCap: 64, slotWait: Duration.seconds(10) },
    // Equal caps keep at most three generations running even after their slots time out.
    titles: { concurrency: 3, hardCap: 3, slotWait: Duration.seconds(30) },
    housekeeping: { concurrency: 4, hardCap: 8, slotWait: Duration.seconds(30) },
  };
const DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS = 30_000;

export const runDaemonWithOptions = (options: OrchestrationEffectDaemonOptions = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const worker = yield* OrchestrationEffectWorkerV2;
      const launches = Option.getOrUndefined(yield* Effect.serviceOption(DelegateLaunches));
      const scope = yield* Effect.scope;
      const requestedLivenessPollIntervalMs =
        options.livenessPollIntervalMs ?? DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;
      const livenessPollIntervalMs = Number.isFinite(requestedLivenessPollIntervalMs)
        ? Math.max(1, Math.floor(requestedLivenessPollIntervalMs))
        : DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;
      const legacyCleanup = yield* Effect.serviceOption(LegacyCleanup.TerminalCleanupWorker);
      if (Option.isSome(legacyCleanup)) {
        let previousUnresolved = -1;
        const cleanUp = Effect.gen(function* () {
          while (true) {
            const result = yield* legacyCleanup.value.drain().pipe(Effect.exit);
            if (Exit.isFailure(result)) {
              yield* Effect.logWarning("Private legacy cleanup remains unresolved", result.cause);
            } else if (result.value.unresolved !== previousUnresolved) {
              previousUnresolved = result.value.unresolved;
              if (previousUnresolved > 0)
                yield* Effect.logWarning("Private legacy cleanup has fenced unknown outcomes", {
                  unresolved: previousUnresolved,
                });
            }
            // Startup drains first; the durable rows and liveness interval recover
            // lost notifications. Started/unknown rows never become physical retries.
            yield* Effect.raceFirst(
              legacyCleanup.value.awaitWork,
              Effect.sleep(Duration.millis(livenessPollIntervalMs)),
            );
          }
        });
        yield* keepRunning("legacy-terminal-cleanup", cleanUp);
      }

      // Each lane owns its own worker pool, hard fiber semaphore, and wakeup queue
      // so slow or wedged effects in one lane cannot starve control or unrelated turns.
      // Long-lived daemon loop: untraced so every worker claim starts its own span cleanly.
      const runLane = Effect.fnUntraced(function* (lane: EffectOutbox.EffectLane) {
        const override = options.lanes?.[lane];
        const configured = { ...DEFAULT_EFFECT_LANE_OPTIONS[lane], ...override };
        const config =
          options.concurrency === undefined || !Number.isFinite(options.concurrency)
            ? configured
            : {
                ...configured,
                concurrency: Math.max(
                  1,
                  Math.min(configured.concurrency, Math.floor(options.concurrency)),
                ),
              };
        const hardSemaphore = yield* Semaphore.make(config.hardCap);
        // Parked starts keep a hard permit. Leave room for other providers and a foreground turn.
        const delegateFilter = Effect.fnUntraced(function* (free: number) {
          if (lane !== "turns" || config.hardCap <= 1) return;
          if (free <= 1) return "foreground" as const;
          if (free === 2 && config.hardCap > 2) return launches ? yield* launches.quotaBlocks : [];
        });
        let inFlight = 0;
        // Jones: keep two turn slots free of worker launches, as the single pool did.
        const maxConcurrentWorkerStarts =
          lane === "turns" && config.concurrency >= 3 ? config.concurrency - 2 : undefined;

        const runWorker = Effect.gen(function* () {
          while (true) {
            // Masked so the permit always passes to the forked attempt, which releases it on exit.
            const outcome = yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                yield* restore(hardSemaphore.take(1));
                const free = config.hardCap - inFlight;
                inFlight++;
                const slot = yield* Deferred.make<"worked" | "idle" | "failed">();
                yield* restore(
                  worker
                    .runOnce({
                      lane,
                      delegateFilter: yield* delegateFilter(free),
                      ...(maxConcurrentWorkerStarts === undefined
                        ? {}
                        : { maxConcurrentWorkerStarts }),
                      launchSlot:
                        lane === "turns"
                          ? {
                              capacity: Math.max(
                                1,
                                Math.min(config.concurrency, config.hardCap) - 1,
                              ),
                              release: Deferred.succeed(slot, "worked"),
                            }
                          : undefined,
                    })
                    .pipe(
                      Effect.map((worked) => (worked ? ("worked" as const) : ("idle" as const))),
                      Effect.catchCause((cause) =>
                        Effect.logWarning("Orchestration effect worker failed", cause).pipe(
                          Effect.as("failed" as const),
                        ),
                      ),
                    ),
                ).pipe(
                  Effect.onExit((exit) => {
                    inFlight--;
                    return hardSemaphore
                      .release(1)
                      .pipe(
                        Effect.andThen(
                          Deferred.succeed(slot, Exit.isSuccess(exit) ? exit.value : "idle"),
                        ),
                      );
                  }),
                  Effect.forkIn(scope),
                );
                // After this wait the slot claims other work while the execution keeps its running
                // row (which blocks its own thread) and settles it later.
                return yield* restore(
                  Deferred.await(slot).pipe(
                    Effect.timeoutOption(config.slotWait),
                    Effect.map(Option.getOrElse(() => "worked" as const)),
                  ),
                );
              }),
            );

            if (outcome === "worked") {
              yield* Effect.yieldNow;
              continue;
            }
            if (outcome === "failed") {
              // Failed claims can leave overdue rows; cool off instead of rescheduling at the one-millisecond floor.
              yield* Effect.sleep(Duration.millis(Math.min(1_000, livenessPollIntervalMs)));
              continue;
            }

            const nextClaimableAt = yield* worker
              .nextClaimableAt({
                lane,
                delegateFilter: yield* delegateFilter(config.hardCap - inFlight),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "Failed to read the next orchestration effect deadline",
                    cause,
                  ).pipe(Effect.as(Option.none<DateTime.Utc>())),
                ),
              );
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            const sleepMs = Option.match(nextClaimableAt, {
              onNone: () => livenessPollIntervalMs,
              onSome: (availableAt) => {
                const untilAvailable = DateTime.toEpochMillis(availableAt) - now;
                return Math.min(livenessPollIntervalMs, untilAvailable > 0 ? untilAvailable : 25);
              },
            });
            yield* Effect.raceFirst(
              worker.awaitWork(lane).pipe(Effect.as("notified" as const)),
              Effect.sleep(Duration.millis(sleepMs)).pipe(Effect.as("scheduled" as const)),
            );
          }
        });

        return yield* Effect.all(
          Array.from({ length: config.concurrency }, () => runWorker),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      });

      return yield* Effect.forEach(EffectOutbox.EFFECT_LANES, runLane, {
        concurrency: "unbounded",
        discard: true,
      });
    }),
  );

export const runDaemon = runDaemonWithOptions();
