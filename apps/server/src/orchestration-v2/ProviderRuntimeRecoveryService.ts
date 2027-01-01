import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as CommandReceipts from "./CommandReceiptStore.ts";
import { readPendingRecoveryStartSettlements } from "../jones/provider/RecoveryStartParentStop.ts";
import {
  admitsPlannedUserResend,
  commitRecoveryResends,
  makeRecoveryUnsentStartProof,
  makeUnsentStartProof,
  recoveryResendEffect,
  resendCommandId,
} from "../jones/provider/UnsentStartProof.ts";
import * as InterruptedPrompt from "../jones/provider/InterruptedPrompt.ts";
import {
  type CheckedPreparedCheckout,
  PreparedStartCheckout,
} from "../jones/workspaceLifecycle/PreparedStartCheckout.ts";
import {
  readStartAdmission,
  UnattendedStartAdmission,
} from "../jones/provider/UnattendedStartAdmission.ts";
import { continuityAdmissionRefusal } from "../jones/goals/continuity/admission.ts";
import { makeUsageLimitRecoveryStore } from "../jones/usageLimitRecovery/Store.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  type ProviderThreadId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  isProviderNativeSubagentThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  isOrchestrationV2WorkActive,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { explicitlyRequested } from "./LimitRecoveryRequest.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceInterrupt from "../jones/orchestration/WorkspaceInterrupt.ts";
import * as OrphanedRunRecords from "../jones/orchestration/OrphanedRunRecords.ts";
import { recoverLiveAnswerDelivery } from "../jones/orchestration/LiveAnswerRecovery.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { adoptStepTurn } from "../workflows/WorkflowStore.ts";
import {
  restartContinuationBlocked,
  restartContinuationRun,
  restartStopRequested,
} from "./RestartContinuation.ts";
import {
  isBufferedProviderNotification,
  isDelegatedResultItem,
  isUnreadSteer,
} from "./NotificationMailbox.ts";
import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import { isStepNodeItem, STEP_NODE_ITEM_TYPES } from "./threadHistoryPaging.ts";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  mergeRestartCancelledBackgroundWork,
  latestStartedRun,
  neverStarted,
  rosterTaskOfItem,
  withRosterTask,
} from "./RestartBackgroundNote.ts";

export class ProviderRuntimeRecoveryError extends Schema.TaggedError<ProviderRuntimeRecoveryError>()(
  "ProviderRuntimeRecoveryError",
  {
    operation: Schema.Literals(["read-projections", "reconcile", "drain-outbox"]),
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Provider runtime recovery failed during ${this.operation}.`;
  }
}

const isProviderRuntimeRecoveryError = Schema.is(ProviderRuntimeRecoveryError);
const isProjectionStoreError = Schema.is(ProjectionStore.ProjectionStoreV2Error);

function isUnreadableThread(error: unknown): error is ProviderRuntimeRecoveryError {
  if (
    !isProviderRuntimeRecoveryError(error) ||
    error.operation !== "read-projections" ||
    !isProjectionStoreError(error.cause)
  )
    return false;
  // Some reads wrap their failure in more than one projection error.
  let cause: unknown = error.cause;
  while (isProjectionStoreError(cause)) cause = cause.cause;
  return !SqlError.isSqlError(cause);
}

export interface ProviderRuntimeRecoverySummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export interface ProviderRuntimeReconciliationSummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export class ProviderRuntimeRecoveryService extends Context.Service<
  ProviderRuntimeRecoveryService,
  {
    readonly reconcile: (
      trigger: "startup" | "shutdown",
    ) => Effect.Effect<ProviderRuntimeReconciliationSummary, ProviderRuntimeRecoveryError>;
    readonly prepareForShutdown: Effect.Effect<void, ProviderRuntimeRecoveryError>;
    readonly recover: Effect.Effect<ProviderRuntimeRecoverySummary, ProviderRuntimeRecoveryError>;
  }
>()("t3/orchestration-v2/ProviderRuntimeRecoveryService") {}

type ContinueRequest = Extract<
  EffectOutbox.PendingOrchestrationEffectV2["request"],
  { readonly type: "provider-runtime.continue" }
>;

const MAX_RESENDS = 3;

/** Its continuation only reports lost background work, so it never retries a compaction. */
function isSettledRun(run: OrchestrationV2Run): boolean {
  return run.status === "completed" || run.status === "waiting";
}

/** An earlier restart already paused its runs, so its record is the only trace that they waited. */
function restartQueue(
  runs: OrchestrationV2ThreadProjection["runs"],
  previous: ContinueRequest | undefined,
) {
  const unheldQueuedRunIds = [
    ...(previous?.unheldQueuedRunIds ?? []),
    ...runs.flatMap((run) => (run.status === "queued" && run.queueHeld !== true ? [run.id] : [])),
  ];
  return unheldQueuedRunIds.length > 0 ? { unheldQueuedRunIds } : {};
}

function nonterminalRuns(projection: ProjectionStore.ProjectionRuntimeRecoveryState) {
  return projection.runs.filter((run) => {
    const status: string = run.status;
    return (
      status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting"
    );
  });
}

/** A new worktree is left out: its message must wait for the worktree, so its setup is retried. */
function preparesExistingWorkspace(run: OrchestrationV2ThreadProjection["runs"][number]): boolean {
  return (
    run.status === "preparing" &&
    (run.workspacePreparation?.type === "root" ||
      run.workspacePreparation?.type === "existing_worktree")
  );
}

function isBackgroundCapableTurnItemType(type: string): boolean {
  return type === "command_execution" || type === "dynamic_tool" || type === "subagent";
}

function isNonterminalTurnItemStatus(status: string): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

/**
 * A delegate_task child. Its own thread is reconciled and continued on its own
 * (here, or in the linked environment it runs in) and reports back through
 * the app, so it is not provider background work.
 */
function isAppOwnedDelegation(task: {
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly childThreadId: ThreadId | null;
  readonly remoteChild?: OrchestrationV2Subagent["remoteChild"];
  readonly driver: OrchestrationV2Subagent["driver"];
}): boolean {
  // A remote reservation belongs to the app before a child receipt is available.
  return (
    task.origin === "app_owned" &&
    (task.childThreadId !== null || task.remoteChild !== undefined || task.driver === "remote")
  );
}

function isAppOwnedDelegationItem(
  item: OrchestrationV2ThreadProjection["turnItems"][number],
): boolean {
  return item.type === "subagent" && isAppOwnedDelegation(item);
}

function providerThreadHasPendingBackgroundTasks(
  providerThread: OrchestrationV2ThreadProjection["providerThreads"][number],
): boolean {
  return (providerThread.pendingBackgroundTasks?.length ?? 0) > 0;
}

function resolveStaleBackgroundItemProviderInstanceId(
  item: OrchestrationV2ThreadProjection["turnItems"][number],
  projection: ProjectionStore.ProjectionRuntimeRecoveryState,
): OrchestrationV2ThreadProjection["thread"]["providerInstanceId"] {
  if (item.runId !== null) {
    const run = projection.runs.find((candidate) => candidate.id === item.runId);
    if (run !== undefined) {
      return run.providerInstanceId;
    }
  }
  if (item.type === "subagent") {
    return item.providerInstanceId;
  }
  if (item.providerThreadId !== null && item.providerThreadId !== undefined) {
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === item.providerThreadId,
    );
    if (providerThread !== undefined) {
      return providerThread.providerInstanceId;
    }
  }
  return projection.providerThreads[0]?.providerInstanceId ?? projection.thread.providerInstanceId;
}

const cancelledItem = (
  item: OrchestrationV2ThreadProjection["turnItems"][number],
  now: DateTime.Utc,
): OrchestrationV2ThreadProjection["turnItems"][number] =>
  item.type === "secret_request" && item.secretStatus === "pending"
    ? { ...item, status: "cancelled", secretStatus: "cancelled", completedAt: now, updatedAt: now }
    : {
        ...item,
        ...("streaming" in item ? { streaming: false } : {}),
        status: "cancelled",
        completedAt: now,
        updatedAt: now,
      };

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const launches = yield* Effect.serviceOption(DelegateLaunches.DelegateLaunches);
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const orphanedRunRecords = yield* Effect.serviceOption(OrphanedRunRecords.OrphanedRunRecords);
  const receipts = yield* Effect.serviceOption(CommandReceipts.CommandReceiptStoreV2);
  const existingAdmission = readStartAdmission(yield* Effect.context());
  const unattendedAdmission = yield* Effect.serviceOption(UnattendedStartAdmission);
  const preparedCheckout = yield* Effect.serviceOption(PreparedStartCheckout);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const usageRecovery = Option.isSome(sql) ? makeUsageLimitRecoveryStore(sql.value) : undefined;
  const orchestrator = yield* Effect.serviceOption(OrchestratorV2);
  const originalAdmission = Option.orElse(existingAdmission, () => unattendedAdmission);
  const proveOriginalUnsent =
    Option.isSome(receipts) && Option.isSome(originalAdmission)
      ? makeUnsentStartProof({
          outbox,
          receipts: receipts.value,
          sink: eventSink,
          refusals: originalAdmission.value.refusals,
        })
      : undefined;
  const provesUnclaimedRestart = Option.isSome(receipts)
    ? InterruptedPrompt.makeUnclaimedRestartProof({
        outbox,
        receipts: receipts.value,
        sink: eventSink,
      })
    : undefined;
  const proveRecoveryUnsent =
    Option.isSome(sql) && Option.isSome(receipts) && Option.isSome(unattendedAdmission)
      ? makeRecoveryUnsentStartProof(sql.value, {
          outbox,
          receipts: receipts.value,
          sink: eventSink,
          refusals: unattendedAdmission.value.refusals,
        })
      : undefined;
  const certifiedUnsent = Effect.fn("ProviderRuntimeRecoveryService.certifiedUnsent")(
    function* (
      projection: ProjectionStore.ProjectionRuntimeRecoveryState,
      run: OrchestrationV2ThreadProjection["runs"][number],
      resendMessage?: OrchestrationV2ConversationMessage,
      checkout?: CheckedPreparedCheckout,
    ) {
      const successor =
        run.usageLimitContinuationOfRunId !== undefined && usageRecovery !== undefined
          ? yield* usageRecovery.getForSuccessor(run.threadId, run.id)
          : null;
      if (
        successor !== null &&
        (successor.state !== "admitted" ||
          successor.commandId === null ||
          successor.runId !== run.usageLimitContinuationOfRunId ||
          successor.stoppedAt !== null ||
          successor.successorAttemptId !== null ||
          successor.successorEvidenceId !== null)
      )
        return false;
      // Only workflow and delegated successors can use unattended admission.
      // Interactive resumes keep the worker's original idempotency key.
      const unattendedSuccessor =
        successor !== null &&
        (projection.thread.lineage.workflowStep === true || run.delegatedTaskId !== undefined);
      const admission =
        resendMessage !== undefined
          ? unattendedAdmission
          : unattendedSuccessor
            ? originalAdmission
            : existingAdmission;
      if (run.activeAttemptId === null || Option.isNone(admission)) return false;
      const { restart, control, goals, environment } = admission.value;
      const attempt = projection.attempts.find(
        (row) => row.id === run.activeAttemptId && row.runId === run.id,
      );
      const provider = projection.providerThreads.find((row) => row.id === run.providerThreadId);
      if (attempt === undefined || provider === undefined || provider.providerSessionId === null)
        return false;
      if (resendMessage === undefined) {
        if (
          proveOriginalUnsent === undefined ||
          !(yield* proveOriginalUnsent(
            run,
            projection.attempts,
            successor?.commandId == null
              ? undefined
              : {
                  commandId: successor.commandId,
                  parentId: projection.thread.lineage.parentThreadId,
                },
          ))
        )
          return false;
      } else if (
        proveRecoveryUnsent === undefined ||
        provider.appThreadId !== run.threadId ||
        provider.providerInstanceId !== run.providerInstanceId ||
        !(yield* proveRecoveryUnsent(run, projection.attempts, resendMessage, checkout))
      )
        return false;
      yield* restart.assertThreadOpen(projection.thread.id);
      yield* eventSink.assertRuntimeStopStartAllowed({
        threadId: projection.thread.id,
        runId: run.id,
      });
      // Absent runtime or native evidence stays unavailable: no producer key, no native ID.
      const runtimeGeneration = provider.runtimeIdentity?.runtimeGeneration;
      yield* control.assertOpen({
        instanceId: provider.providerInstanceId,
        threadId: projection.thread.id,
        nativeThreadId: provider.nativeThreadRef?.nativeId ?? null,
        producer:
          runtimeGeneration === undefined
            ? null
            : {
                instanceId: provider.providerInstanceId,
                providerSessionId: provider.providerSessionId,
                runtimeGeneration,
              },
      });
      const fresh = yield* projections.getThreadRecords(projection.thread.id, [
        "runs",
        "attempts",
        "providerThreads",
      ]);
      const currentRun = fresh.runs.find((row) => row.id === run.id);
      const currentAttempt = fresh.attempts.find((row) => row.id === attempt.id);
      const currentProvider = fresh.providerThreads.find((row) => row.id === provider.id);
      if (
        currentRun?.activeAttemptId !== attempt.id ||
        currentRun.status !== run.status ||
        currentRun.providerThreadId !== provider.id ||
        !modelSelectionsEqual(currentRun.modelSelection, run.modelSelection) ||
        currentAttempt?.runId !== run.id ||
        currentAttempt.providerThreadId !== attempt.providerThreadId ||
        currentProvider?.providerSessionId !== provider.providerSessionId ||
        currentProvider.providerInstanceId !== provider.providerInstanceId ||
        currentProvider.driver !== provider.driver ||
        currentProvider.nativeThreadRef?.nativeId !== provider.nativeThreadRef?.nativeId ||
        currentProvider.runtimeIdentity?.runtimeGeneration !==
          provider.runtimeIdentity?.runtimeGeneration ||
        fresh.thread.archivedAt !== null ||
        fresh.thread.deletedAt !== null ||
        fresh.thread.settledAt != null
      )
        return false;
      yield* eventSink.assertRuntimeStopStartAllowed({
        threadId: projection.thread.id,
        runId: run.id,
      });
      const environmentId = yield* environment.getEnvironmentId;
      const requirement = yield* goals.requirementFor(environmentId, projection.thread.id);
      // A native binding without its native ID is no continuity owner; a required owner refuses.
      const nativeThreadId = provider.nativeThreadRef?.nativeId ?? null;
      return (
        continuityAdmissionRefusal(
          requirement,
          nativeThreadId === null
            ? null
            : {
                environmentId,
                threadId: projection.thread.id,
                providerInstanceId: provider.providerInstanceId,
                providerThreadId: provider.id,
                driver: provider.driver,
                nativeThreadId,
              },
        ) === undefined
      );
    },
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      () => Effect.succeed(false),
    ),
  );
  const certifiedUnprepared = Effect.fn("ProviderRuntimeRecoveryService.certifiedUnprepared")(
    function* (
      projection: ProjectionStore.ProjectionRuntimeRecoveryState,
      run: OrchestrationV2ThreadProjection["runs"][number],
    ) {
      const admission = Option.orElse(existingAdmission, () => unattendedAdmission);
      if (
        run.status !== "preparing" ||
        !preparesExistingWorkspace(run) ||
        !neverStarted(run) ||
        run.activeAttemptId === null ||
        Option.isNone(admission)
      )
        return false;
      const attempt = projection.attempts.find(
        (row) => row.id === run.activeAttemptId && row.runId === run.id,
      );
      if (
        attempt === undefined ||
        attempt.reason !== "initial" ||
        attempt.attemptOrdinal !== 1 ||
        attempt.status !== "pending" ||
        attempt.startedAt !== null ||
        attempt.providerTurnId !== null ||
        projection.attempts.filter((row) => row.runId === run.id).length !== 1
      )
        return false;
      const startRows = (yield* outbox.listByThreadId(run.threadId)).filter(
        (row) =>
          (row.request.type === "provider-turn.start" ||
            row.request.type === "provider-turn.restart") &&
          row.request.runId === run.id,
      );
      if (startRows.length > 0) return false;
      const { restart } = admission.value;
      yield* restart.assertThreadOpen(projection.thread.id);
      yield* eventSink.assertRuntimeStopStartAllowed({
        threadId: projection.thread.id,
        runId: run.id,
      });
      const fresh = yield* projections.getThreadRecords(projection.thread.id, ["runs", "attempts"]);
      const currentRun = fresh.runs.find((row) => row.id === run.id);
      const currentAttempt = fresh.attempts.find((row) => row.id === attempt.id);
      if (
        currentRun?.activeAttemptId !== attempt.id ||
        currentRun.status !== "preparing" ||
        !preparesExistingWorkspace(currentRun) ||
        !neverStarted(currentRun) ||
        !modelSelectionsEqual(currentRun.modelSelection, run.modelSelection) ||
        currentAttempt?.runId !== run.id ||
        currentAttempt.status !== "pending" ||
        currentAttempt.startedAt !== null ||
        currentAttempt.providerTurnId !== null ||
        fresh.thread.archivedAt !== null ||
        fresh.thread.deletedAt !== null ||
        fresh.thread.settledAt != null
      )
        return false;
      yield* eventSink.assertRuntimeStopStartAllowed({
        threadId: projection.thread.id,
        runId: run.id,
      });
      return true;
    },
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      () => Effect.succeed(false),
    ),
  );
  type RecoverySession = ProjectionStore.ProjectionRuntimeRecoveryState["providerSessions"][number];
  /** Shared sessions stop on their first recovered thread; later threads still decide wakes from pre-recovery liveness. */
  const sessionsLiveAtStart = (
    projection: ProjectionStore.ProjectionRuntimeRecoveryState,
    stoppedThisPass: ReadonlyMap<string, RecoverySession>,
  ) => {
    const sessions = new Map(projection.providerSessions.map((session) => [session.id, session]));
    for (const providerThread of projection.providerThreads) {
      const stopped =
        providerThread.providerSessionId === null
          ? undefined
          : stoppedThisPass.get(providerThread.providerSessionId);
      if (stopped !== undefined) sessions.set(stopped.id, stopped);
    }
    return [...sessions.values()];
  };

  // An absent provider turn does not prove that the original native prefix was unsent.
  // Keep the original status/time and let unknown outcomes settle as Interrupted.
  const previousContinuation = Effect.fn("ProviderRuntimeRecoveryService.previousContinuation")(
    function* (threadId: ThreadId, run: OrchestrationV2Run) {
      if (run.restartContinuationOfRunId === undefined) return;
      const previous = yield* outbox
        .get(`effect:restart-continuation:${run.restartContinuationOfRunId}`)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({ operation: "reconcile", threadId, cause }),
          ),
        );
      const request = Option.getOrUndefined(previous)?.request;
      return request?.type === "provider-runtime.continue" ? request : undefined;
    },
  );

  /** Whether this continuation was told of lost work, its own source's or an unfinished chain's. */
  const continuesRestartNote = Effect.fn("ProviderRuntimeRecoveryService.continuesRestartNote")(
    function* (run: OrchestrationV2Run) {
      let current = run;
      while (current.restartContinuationOfRunId !== undefined) {
        const previous: OrchestrationV2Run | undefined = yield* projections
          .getRun(run.threadId, current.restartContinuationOfRunId)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "read-projections",
                  threadId: run.threadId,
                  cause,
                }),
            ),
          );
        if (previous === undefined || previous.ordinal >= current.ordinal) return false;
        if ((previous.restartCancelledBackgroundWork?.length ?? 0) > 0) return true;
        if (previous.status === "completed" || previous.restartNoteRead === true) return false;
        current = previous;
      }
      return false;
    },
  );

  /** The agent's own steps prove it read the prompt. Decided at the cut: retention deletes them later. */
  const agentActedInRun = Effect.fn("ProviderRuntimeRecoveryService.agentActedInRun")(function* (
    run: OrchestrationV2Run,
    openItems: OrchestrationV2ThreadProjection["turnItems"],
  ) {
    const isAgentStep = (item: OrchestrationV2ThreadProjection["turnItems"][number]) =>
      item.runId === run.id && item.providerTurnId !== null && isStepNodeItem(item);
    if (openItems.some(isAgentStep)) return true;
    // The recovery projection omits finished steps, all there is when the cut fell between two.
    const { turnItems } = yield* projections
      .getThreadRecords(run.threadId, ["turnItems"], {
        turnItemRunIds: [run.id],
        turnItemTypes: STEP_NODE_ITEM_TYPES,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderRuntimeRecoveryError({
              operation: "read-projections",
              threadId: run.threadId,
              cause,
            }),
        ),
      );
    return turnItems.some(isAgentStep);
  });

  const reconcileProjection = Effect.fn("ProviderRuntimeRecoveryService.reconcileProjection")(
    function* (
      stored: ProjectionStore.ProjectionRuntimeRecoveryState,
      trigger: "startup" | "shutdown",
      continueAfterRestart: boolean,
      stoppedThisPass: ReadonlyMap<string, RecoverySession>,
      checkedCheckouts: ReadonlyMap<string, CheckedPreparedCheckout> | undefined,
    ) {
      const now = yield* DateTime.now;
      const projection = stored;
      let runs = [] as Array<OrchestrationV2ThreadProjection["runs"][number]>;
      for (const run of nonterminalRuns(projection)) {
        if (run.status === "waiting") {
          const checkpointEffects = yield* outbox
            .listByCommandId(CommandId.make(`command:effect:checkpoint.capture:${run.id}`))
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderRuntimeRecoveryError({
                    operation: "reconcile",
                    threadId: projection.thread.id,
                    cause,
                  }),
              ),
            );
          const hasReplayableCheckpoint = checkpointEffects.some(
            (effect) =>
              effect.request.type === "checkpoint.capture" &&
              effect.request.runId === run.id &&
              (effect.status === "pending" || effect.status === "running"),
          );
          if (hasReplayableCheckpoint) continue;
        }
        runs.push(run);
      }
      const pendingRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const questionItems = new Map(
        (projection.turnItems ?? []).flatMap((item) =>
          item.type === "user_input_request" ? [[item.requestId, item] as const] : [],
        ),
      );
      // The lost provider callback cannot resume; persisted questions can be
      // answered by a new user message in threads that accept messages.
      const questions = pendingRequests.filter((request) => {
        const item = questionItems.get(request.id);
        return (
          request.kind === "user_input" &&
          request.responseCapability.type === "live" &&
          item?.nodeId === request.nodeId &&
          item.questions.length > 0 &&
          item.questions.every((question) => question.question.trim().length > 0) &&
          !isProviderNativeSubagentThread(projection.thread)
        );
      });
      const recoveredRequestIds = new Set(questions.map((request) => request.id));
      // An orphaned message-mode question has no card to answer or dismiss.
      const messageRequests = pendingRequests.filter(
        (request) =>
          recoveredRequestIds.has(request.id) ||
          (request.responseCapability.type === "message" &&
            (request.kind !== "user_input" ||
              questionItems.get(request.id)?.nodeId === request.nodeId)),
      );
      const messageRequestIds = new Set(messageRequests.map((request) => request.id));
      const messageRequestNodeIds = new Set(messageRequests.map((request) => request.nodeId));
      const requests = pendingRequests.filter((request) => !messageRequestIds.has(request.id));
      // Delegated task rows, items and nodes stay open: the child settles them.
      const delegatedTaskNodeIds = new Set<string>([
        ...(projection.subagents ?? []).filter(isAppOwnedDelegation).map((subagent) => subagent.id),
        ...(projection.turnItems ?? []).flatMap((item) =>
          item.type === "subagent" && isAppOwnedDelegation(item) ? [item.subagentId] : [],
        ),
      ]);
      const detail = `Cancelled because the server ${trigger === "startup" ? "restarted" : "shut down"} before the provider work completed.`;
      const commandId = CommandId.make(
        `command:runtime-reconcile:${trigger}:${projection.thread.id}:${DateTime.formatIso(now)}`,
      );
      const allocateEventId = () =>
        ids.allocate.event({ threadId: projection.thread.id, commandId }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "reconcile",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
      const events: Array<OrchestrationV2DomainEvent> = [];
      const cancelledBackgroundWork = new Map<
        ProviderThreadId,
        Array<OrchestrationV2RestartCancelledBackgroundWork>
      >();
      const cancelledBackgroundNativeIds = new Set<string>();
      const cutCommands: Array<OrchestrationV2ThreadProjection["turnItems"][number]> = [];
      const recordCancelledBackgroundWork = (
        providerThreadId: ProviderThreadId | null | undefined,
        work: OrchestrationV2RestartCancelledBackgroundWork,
      ) => {
        if (providerThreadId == null) return;
        const existing = cancelledBackgroundWork.get(providerThreadId);
        if (existing === undefined) cancelledBackgroundWork.set(providerThreadId, [work]);
        else existing.push(work);
      };
      const recordCancelledBackgroundItem = (
        item: OrchestrationV2ThreadProjection["turnItems"][number],
      ) => {
        if (!isBackgroundCapableTurnItemType(item.type)) return;
        const awaitingId = awaitingProviderThreadId(item, projection.runs);
        const ownProviderThread =
          item.providerThreadId === awaitingId
            ? undefined
            : (projection.providerThreads ?? []).find(
                (candidate) => candidate.id === item.providerThreadId,
              );
        const work = cancelledTurnItemWork(
          item,
          ownProviderThread?.nativeThreadRef?.nativeId ?? undefined,
        );
        if (work === undefined) return;
        const nativeId = item.nativeItemRef?.nativeId;
        // The roster can list this work too: record it once, keeping its wait.
        const rosterTask = rosterTaskOfItem(
          item,
          projection.providerThreads?.find((candidate) => candidate.id === awaitingId)
            ?.pendingBackgroundTasks ?? [],
        );
        recordCancelledBackgroundWork(awaitingId, withRosterTask(work, rosterTask));
        if (nativeId != null) {
          cancelledBackgroundNativeIds.add(nativeId);
        }
        if (rosterTask !== undefined) {
          cancelledBackgroundNativeIds.add(rosterTask.taskId);
        }
      };
      const unstartedRuns = runs.filter(
        (run) =>
          (run.status === "starting" || run.status === "preparing") &&
          neverStarted(run) &&
          !projection.providerTurns.some((turn) => turn.runAttemptId === run.activeAttemptId) &&
          !projection.runtimeRequests.some(
            (request) =>
              request.status === "pending" &&
              projection.nodes.some((node) => node.id === request.nodeId && node.runId === run.id),
          ),
      );
      // A consumed claim can still own local settlement after process loss.
      const pendingSettlements =
        unstartedRuns.length > 0 && Option.isSome(sql)
          ? yield* readPendingRecoveryStartSettlements(sql.value, projection.thread.id)
          : [];
      const settlementRuns = unstartedRuns.filter(
        (run) => pendingSettlements.filter((row) => row.run_id === run.id).length === 1,
      );
      const keepEffectIds = pendingSettlements
        .filter((row) => settlementRuns.some((run) => run.id === row.run_id))
        .map((row) => row.effect_id);
      const startCandidates = unstartedRuns.filter((run) => !settlementRuns.includes(run));
      const queuedRuns = projection.runs.filter((run) => run.status === "queued");
      const pendingRuns = [...startCandidates, ...queuedRuns];
      const queuedMessages =
        pendingRuns.length === 0
          ? []
          : [
              ...(yield* projections
                .getMessagesById(
                  projection.thread.id,
                  pendingRuns.map((run) => run.userMessageId),
                )
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderRuntimeRecoveryError({
                        operation: "read-projections",
                        threadId: projection.thread.id,
                        cause,
                      }),
                  ),
                )).values(),
            ];
      // The committed workspace move already has its own continuation. Preserve owner holds.
      const queuedResume = WorkspaceInterrupt.pendingResume(queuedRuns, queuedMessages);
      const bufferedMessageIds = new Set(
        queuedMessages.filter(isBufferedProviderNotification).map((message) => message.id),
      );
      // The CLI and agents launch threads for the user too. A delegated task or a workflow step
      // reports its cancelled run to whoever waits for it instead.
      const launchedForUser =
        !isDelegatedAppThread(projection.thread) && projection.thread.workflowRun == null;
      const preparingMessageIds = new Set(
        unstartedRuns.flatMap((run) => (run.status === "preparing" ? [run.userMessageId] : [])),
      );
      const retryableMessageIds = new Set(
        queuedMessages
          .filter(
            (message) =>
              (message.createdBy === "user" ||
                (launchedForUser &&
                  message.createdBy === "agent" &&
                  preparingMessageIds.has(message.id))) &&
              message.scheduledTaskId === undefined &&
              message.notification === undefined &&
              message.delegatedCompletion === undefined,
          )
          .map((message) => message.id),
      );
      // Only an original durable no-effect certificate can keep input eligible for replay.
      const durableRecoverySuccessors = new Set<string>();
      if (usageRecovery !== undefined) {
        for (const run of runs) {
          const owner = yield* usageRecovery.getForSuccessor(run.threadId, run.id);
          if (owner !== null) durableRecoverySuccessors.add(run.id);
        }
      }
      const systemMessageIds = new Set(
        queuedMessages
          .filter(
            (message) =>
              message.createdBy === "system" &&
              message.creationSource === "server" &&
              message.scheduledTaskId === undefined,
          )
          .map((message) => message.id),
      );
      const belongsToStep = (run: OrchestrationV2ThreadProjection["runs"][number]) =>
        Option.isNone(sql)
          ? Effect.succeed(false)
          : adoptStepTurn({
              messageId: run.userMessageId,
              threadId: projection.thread.id,
              turnId: run.id,
            }).pipe(
              Effect.provideService(SqlClient.SqlClient, sql.value),

              Effect.mapError(
                (cause) =>
                  new ProviderRuntimeRecoveryError({
                    operation: "reconcile",
                    threadId: projection.thread.id,
                    cause,
                  }),
              ),
            );
      const resendsOf = (run: OrchestrationV2ThreadProjection["runs"][number]) =>
        outbox.listByCommandId(resendCommandId(run)).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "reconcile",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
      const readFailed = (cause: unknown) =>
        new ProviderRuntimeRecoveryError({
          operation: "read-projections",
          threadId: projection.thread.id,
          cause,
        });
      const stopRequested = (run: OrchestrationV2ThreadProjection["runs"][number]) =>
        restartStopRequested(projections.getThreadRecords, projection.thread, run).pipe(
          Effect.mapError(readFailed),
        );
      // The queue may have promoted that continuation just before the cut.
      const promotedResume =
        queuedResume === undefined
          ? InterruptedPrompt.promotedHandoffResume(startCandidates, queuedMessages)
          : undefined;
      const unsentResumeStart =
        promotedResume !== undefined &&
        (yield* certifiedUnsent(projection, promotedResume)) &&
        !(yield* stopRequested(promotedResume))
          ? promotedResume
          : undefined;
      const handoffResume = queuedResume ?? unsentResumeStart;
      const resentRuns: Array<OrchestrationV2ThreadProjection["runs"][number]> = [];
      const resends: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
      for (const run of startCandidates) {
        const message = queuedMessages.find((candidate) => candidate.id === run.userMessageId);
        const durable = durableRecoverySuccessors.has(run.id);
        const userPrompt = !durable && retryableMessageIds.has(run.userMessageId);
        const systemWorkflowPrompt =
          !durable && !userPrompt && systemMessageIds.has(run.userMessageId);
        if (
          (run.status === "preparing" && (!systemWorkflowPrompt || trigger !== "startup")) ||
          (durable && trigger !== "startup") ||
          (!continueAfterRestart && !durable) ||
          message === undefined ||
          (userPrompt &&
            (pendingRequests.length > 0 ||
              !admitsPlannedUserResend({
                run,
                runs: projection.runs,
                trigger,
                now,
                resends: yield* resendsOf(run),
              }))) ||
          message.notification !== undefined ||
          message.delegatedCompletion !== undefined ||
          (!durable &&
            !userPrompt &&
            !systemWorkflowPrompt &&
            message.scheduledTaskId === undefined &&
            message.creationSource !== "mcp") ||
          restartContinuationBlocked(projection, run, now, false) ||
          !(yield* durable
            ? certifiedUnsent(projection, run)
            : certifiedUnsent(projection, run, message, checkedCheckouts?.get(run.id))) ||
          (yield* stopRequested(run))
        )
          continue;
        // Adopt a proved unstarted workflow prompt only after durable unsent-start proof succeeds.
        if (systemWorkflowPrompt && !(yield* belongsToStep(run))) continue;
        if (
          (yield* resendsOf(run)).filter(
            (effect) => effect.attemptCount > 0 || run.status === "preparing",
          ).length >= MAX_RESENDS
        )
          continue;
        resentRuns.push(run);
        resends.push(recoveryResendEffect(run, commandId));
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: run,
        });
      }
      const retryableRuns = yield* Effect.filter(
        startCandidates.filter(
          (run) =>
            (run.status === "starting" || preparesExistingWorkspace(run)) &&
            retryableMessageIds.has(run.userMessageId) &&
            !durableRecoverySuccessors.has(run.id) &&
            !resentRuns.includes(run),
        ),
        (run) =>
          Effect.gen(function* () {
            if (preparesExistingWorkspace(run)) return yield* certifiedUnprepared(projection, run);
            if (yield* certifiedUnsent(projection, run)) return true;
            // A resend prepared at shutdown adds a start row, which ends the original certificate.
            // The recovery certificate covers that chain, so the message stays held as it was.
            const message = queuedMessages.find((candidate) => candidate.id === run.userMessageId);
            return (
              Option.isSome(existingAdmission) &&
              message !== undefined &&
              run.workspacePreparation === undefined &&
              (yield* resendsOf(run)).length > 0 &&
              (yield* certifiedUnsent(projection, run, message, checkedCheckouts?.get(run.id)))
            );
          }),
      );
      const keptRuns = [
        ...retryableRuns,
        ...resentRuns,
        ...(unsentResumeStart === undefined ? [] : [unsentResumeStart]),
      ];
      if (unsentResumeStart !== undefined) {
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: unsentResumeStart.id,
          providerInstanceId: unsentResumeStart.providerInstanceId,
          occurredAt: now,
          payload: InterruptedPrompt.requeuedHandoffResume(unsentResumeStart),
        });
      }
      for (const run of keptRuns) {
        for (const attempt of projection.attempts.filter(
          (candidate) => candidate.id === run.activeAttemptId && candidate.status === "running",
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: attempt.rootNodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...attempt, status: "pending", startedAt: null },
          });
        }
        for (const node of projection.nodes.filter(
          (candidate) => candidate.id === run.rootNodeId && candidate.status === "running",
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: node.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...node, status: "pending", startedAt: null },
          });
        }
      }
      for (const run of retryableRuns) {
        const workspace = run.workspacePreparation;
        if (run.status !== "preparing" || workspace === undefined) continue;
        const worktreePath = workspace.type === "existing_worktree" ? workspace.worktreePath : null;
        if (projection.thread.worktreePath === worktreePath) continue;
        // A launch into an existing empty thread binds its workspace only while preparing.
        events.push({
          id: yield* allocateEventId(),
          type: "thread.metadata-updated",
          threadId: projection.thread.id,
          occurredAt: now,
          payload: {
            ...projection.thread,
            worktreePath,
            branch: workspace.branch ?? null,
            updatedAt: now,
          },
        });
      }
      const retryableItems =
        retryableRuns.length === 0
          ? []
          : (yield* projections
              .getThreadRecords(projection.thread.id, ["turnItems"], {
                turnItemTypes: ["user_message"],
                turnItemRunIds: retryableRuns.map((run) => run.id),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeRecoveryError({
                      operation: "read-projections",
                      threadId: projection.thread.id,
                      cause,
                    }),
                ),
              )).turnItems;
      for (const item of retryableItems) {
        if (item.type !== "user_message" || !retryableMessageIds.has(item.messageId)) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: {
            ...item,
            inputIntent: "queued_turn",
            status: "pending",
            startedAt: null,
            completedAt: null,
            updatedAt: now,
          },
        });
      }
      runs = runs.filter((run) => !keptRuns.includes(run) && !settlementRuns.includes(run));
      const restartCandidate =
        handoffResume === undefined && continueAfterRestart && trigger === "startup"
          ? restartContinuationRun(
              { ...projection, providerSessions: sessionsLiveAtStart(projection, stoppedThisPass) },
              now,
            )
          : undefined;
      const continuationRun =
        restartCandidate !== undefined && !durableRecoverySuccessors.has(restartCandidate.id)
          ? restartCandidate
          : undefined;
      // A later completed run releases a hold. With none to come, a workflow step would wait forever.
      let stepWaits =
        continuationRun === undefined && keptRuns.length === 0
          ? queuedRuns.filter((run) => systemMessageIds.has(run.userMessageId))
          : [];
      let captureReleases = false;
      if (stepWaits.length > 0) {
        // The recovery projection leaves out ended runs.
        const latestRun = (yield* projections
          .getThreadRecords(projection.thread.id, ["runs"], {
            runStatuses: [],
            includeLatestExecutedRun: true,
          })
          .pipe(Effect.mapError(readFailed))).runs[0];
        // After a Stop or a failure, a hold waits for a person.
        const holdEnds =
          latestRun !== undefined &&
          latestRun.status !== "failed" &&
          latestRun.status !== "interrupted" &&
          !(yield* stopRequested(latestRun));
        // A planned stop prepares the continuation before this pass, and a completed run
        // releases the queue once its checkpoint is captured.
        const [continues, captures] = yield* Effect.all([
          outbox.hasPendingRestartContinuation(projection.thread.id),
          outbox.hasUnsettledCheckpointCapture(projection.thread.id),
        ]).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "reconcile",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
        captureReleases = captures && holdEnds && isSettledRun(latestRun);
        stepWaits =
          captureReleases || (continues && continueAfterRestart)
            ? []
            : stepWaits.filter((run) => run.queueHeld !== true || holdEnds);
      }
      const heldRuns = [
        ...retryableRuns,
        ...queuedRunsInDeliveryOrder({ runs: queuedRuns, messages: queuedMessages }),
      ];
      for (const [index, run] of heldRuns.entries()) {
        if (run.id === handoffResume?.id) continue;
        if (
          bufferedMessageIds.has(run.userMessageId) ||
          (stepWaits.includes(run) && (yield* belongsToStep(run)))
        ) {
          runs.push(run);
          continue;
        }
        if (
          run.queueHeld === true &&
          run.steerWhenReadyRunId === undefined &&
          retryableRuns.length === 0
        )
          continue;
        // Holding across a restart clears any pre-restart deferred-steer binding so the
        // held message cannot be auto-promoted before the user releases it.
        const { steerWhenReadyRunId: _steerWhenReady, ...heldRun } = run;
        // Recovery skips held queues, so a hold here would hide the step from the next restart.
        if (captureReleases && systemMessageIds.has(run.userMessageId)) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...heldRun,
            status: "queued",
            queueHeld: true,
            ...(retryableRuns.length === 0 ? {} : { queuePosition: index + 1 }),
          },
        });
      }
      const unsentResumeRunIds = (yield* Effect.filter(
        runs.filter(
          (run) =>
            run.usageLimitContinuationOfRunId !== undefined &&
            !durableRecoverySuccessors.has(run.id),
        ),
        (run) => certifiedUnsent(projection, run),
      )).map((run) => run.id);
      const limitRecovery = projection.thread.limitRecovery;
      // Rearm only a positively certified original no-effect attempt. A null
      // startedAt or missing native turn cannot authorize another Resume.
      // A clean shutdown already ended its unsent resume, so one still open at startup was cut by a crash.
      const crashedResumes = (limitRecovery?.crashedResumes ?? 0) + (trigger === "startup" ? 1 : 0);
      const resumeGivenUp =
        limitRecovery?.autoResume === true &&
        unsentResumeRunIds.length > 0 &&
        crashedResumes >= MAX_RESENDS;
      // The unsent resume spent the worker's request id, so a fresh one lets it send again. An
      // untagged resume from an older server stays cancelled: its copy couldn't be hidden.
      if (limitRecovery?.autoResume === true && unsentResumeRunIds.length > 0) {
        events.push({
          id: yield* allocateEventId(),
          type: "thread.metadata-updated",
          threadId: projection.thread.id,
          occurredAt: now,
          payload: {
            ...projection.thread,
            limitRecovery: {
              ...limitRecovery,
              autoResume: !resumeGivenUp,
              crashedResumes,
              // A legacy worker ID can also represent a refused explicit retry. Keep its
              // missing flag so the failed run can disambiguate it at dispatch.
              ...(explicitlyRequested(limitRecovery) && { explicitResume: true }),
              requestId: commandId,
            },
            updatedAt: now,
          },
        });
      }
      // The worker sends the auto-resume again, so the unsent copy leaves the transcript the way
      // cancelled queued input does.
      const unsentResumePrompts =
        unsentResumeRunIds.length === 0
          ? []
          : (yield* projections
              .getThreadRecords(projection.thread.id, ["turnItems"], {
                turnItemTypes: ["user_message"],
                turnItemRunIds: unsentResumeRunIds,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeRecoveryError({
                      operation: "read-projections",
                      threadId: projection.thread.id,
                      cause,
                    }),
                ),
              )).turnItems;
      const interruptedPrompts = yield* InterruptedPrompt.recoverInterruptedPrompts({
        projection,
        cutRuns: runs,
        projections,
        stopRequested,
        provesUnclaimedRestart,
        now,
      }).pipe(Effect.mapError(readFailed));
      for (const item of interruptedPrompts.items) {
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: item,
        });
      }
      const rewrittenPromptIds = new Set([
        ...unsentResumePrompts.map((item) => item.id),
        ...interruptedPrompts.itemIds,
      ]);
      for (const item of unsentResumePrompts) {
        if (item.type !== "user_message") continue;
        const active =
          item.status === "pending" || item.status === "running" || item.status === "waiting";
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: {
            ...item,
            ...(active ? { status: "cancelled", completedAt: now } : {}),
            inputIntent: "queued_turn",
            updatedAt: now,
          },
        });
      }
      for (const question of questions) {
        events.push({
          id: yield* allocateEventId(),
          type: "runtime-request.updated",
          threadId: projection.thread.id,
          nodeId: question.nodeId,
          occurredAt: now,
          payload: { ...question, responseCapability: { type: "message" } },
        });
      }
      for (const request of requests) {
        events.push({
          id: yield* allocateEventId(),
          type: "runtime-request.updated",
          threadId: projection.thread.id,
          nodeId: request.nodeId,
          occurredAt: now,
          payload: {
            ...request,
            status: trigger === "startup" ? "expired" : "cancelled",
            responseCapability: {
              type: "not_resumable",
              reason: `The server ${trigger === "startup" ? "restarted" : "shut down"} before this runtime request was resolved.`,
            },
            resolvedAt: now,
          },
        });
        // A run this pass cuts ends its own cards below. A background subagent's belong to no run.
        const inCutRun = (runId: RunId | null) => runs.some((run) => run.id === runId);
        const node = projection.nodes.find((candidate) => candidate.id === request.nodeId);
        if (
          node !== undefined &&
          !inCutRun(node.runId) &&
          // Jones: a kept question still waits on its node.
          !questions.some((question) => question.nodeId === node.id)
        ) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId: projection.thread.id,
            ...(node.runId === null ? {} : { runId: node.runId }),
            nodeId: node.id,
            occurredAt: now,
            payload: { ...node, status: "cancelled", completedAt: now },
          });
        }
        const card = projection.turnItems.find(
          (item) =>
            (item.type === "approval_request" || item.type === "user_input_request") &&
            item.requestId === request.id,
        );
        if (card !== undefined && !inCutRun(card.runId)) {
          events.push({
            id: yield* allocateEventId(),
            type: "turn-item.updated",
            threadId: projection.thread.id,
            ...(card.runId === null ? {} : { runId: card.runId }),
            ...(card.nodeId === null ? {} : { nodeId: card.nodeId }),
            occurredAt: now,
            payload: cancelledItem(card, now),
          });
        }
      }
      for (const run of runs) {
        // A cancelled run is skipped by the next send. Keep an unbound worktree setup
        // retryable like Stop does, or that send would start in the project checkout.
        const status =
          run.status === "preparing" &&
          run.workspacePreparation?.type === "worktree" &&
          projection.thread.worktreePath === null
            ? "interrupted"
            : "cancelled";
        const continuesNote = run.status === "running" && (yield* continuesRestartNote(run));
        const restartNoteRead =
          continuesNote && (yield* agentActedInRun(run, projection.turnItems ?? []));
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...run,
            status,
            queuePosition: null,
            completedAt: now,
            ...(restartNoteRead ? { restartNoteRead } : {}),
          },
        });
        for (const attempt of projection.attempts.filter(
          (candidate) =>
            candidate.runId === run.id &&
            (candidate.status === "pending" || candidate.status === "running"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: attempt.rootNodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...attempt, status, completedAt: now },
          });
        }
        for (const node of projection.nodes.filter(
          (candidate) =>
            candidate.runId === run.id &&
            !messageRequestNodeIds.has(candidate.id) &&
            !delegatedTaskNodeIds.has(candidate.id) &&
            (candidate.status === "pending" ||
              candidate.status === "running" ||
              candidate.status === "waiting"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: node.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...node, status, completedAt: now },
          });
        }
        for (const providerTurn of projection.providerTurns.filter(
          (candidate) =>
            candidate.runAttemptId !== null &&
            projection.attempts.some(
              (attempt) => attempt.id === candidate.runAttemptId && attempt.runId === run.id,
            ) &&
            (candidate.status === "pending" || candidate.status === "running"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "provider-turn.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: providerTurn.nodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...providerTurn, status: "cancelled", completedAt: now },
          });
        }
        for (const message of projection.messages.filter(
          (candidate) => candidate.runId === run.id && candidate.streaming,
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "message.updated",
            threadId: projection.thread.id,
            runId: run.id,
            ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...message, streaming: false, updatedAt: now },
          });
        }
        for (const item of projection.turnItems.filter(
          (candidate) =>
            candidate.runId === run.id &&
            !rewrittenPromptIds.has(candidate.id) &&
            (candidate.nodeId === null || !messageRequestNodeIds.has(candidate.nodeId)) &&
            !isAppOwnedDelegationItem(candidate) &&
            // A link card waits on the user, not the run, and answers by message.
            candidate.type !== "link_request" &&
            // So does a feedback card, answered from what it recorded.
            candidate.type !== "feedback_request" &&
            // The orchestrator checks pending steers against their delivery evidence.
            candidate.type !== "handoff_request" &&
            // The orchestrator sends a steer or result the provider never reported reading again.
            !isUnreadSteer(candidate) &&
            !isDelegatedResultItem(candidate) &&
            (candidate.status === "pending" ||
              candidate.status === "running" ||
              candidate.status === "waiting"),
        )) {
          // Cut native subagents do not resume; record them for the continuation to restart.
          if (run.status === "waiting") recordCancelledBackgroundItem(item);
          else if (item.type === "subagent" && item.origin === "provider_native")
            recordCancelledBackgroundItem(item);
          else if (run.status === "running" && item.type === "command_execution") {
            if (continuesNote) recordCancelledBackgroundItem(item);
            else cutCommands.push(item);
          }
          events.push({
            id: yield* allocateEventId(),
            type: "turn-item.updated",
            threadId: projection.thread.id,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload:
              status === "interrupted" && item.type === "command_execution"
                ? {
                    ...item,
                    status,
                    title: "Workspace preparation interrupted",
                    output: detail,
                    completedAt: now,
                    updatedAt: now,
                  }
                : cancelledItem(item, now),
          });
        }
        const unsentResume = unsentResumeRunIds.includes(run.id);
        // Queued runs and unsent resumes leave no visible turn behind, so there is nothing to explain
        // until the resumes stop.
        if (run.status === "queued" || (unsentResume && !resumeGivenUp)) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position, after the run's existing items.
            ordinal: 0,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            // Clients offer Retry on the row Stop writes, so a retryable setup needs it too.
            ...(status === "interrupted"
              ? {
                  id: ids.derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-result" }),
                  type: "run_interrupt_result" as const,
                  status,
                  title: "Interrupted",
                  message: `The server ${trigger === "startup" ? "restarted" : "shut down"} during worktree setup.`,
                }
              : {
                  id: ids.derive.runSignalTurnItem({ runId: run.id, signal: "server-recovery" }),
                  type: "system_notice" as const,
                  status: "completed" as const,
                  ...(unsentResume
                    ? {
                        title: "Auto-resume stopped",
                        message: `Auto-resume is off for this thread because the server crashed ${crashedResumes} times while resuming it after the usage limit. Resume it yourself or send a message to try again.`,
                      }
                    : interruptedPrompts.unconfirmedRunIds.has(run.id)
                      ? InterruptedPrompt.unconfirmedPromptNotice(trigger)
                      : {
                          title: trigger === "startup" ? "Server restarted" : "Server shut down",
                          message: detail,
                        }),
                }),
          },
        });
      }
      // Blocking waits die with their turn; let child results wake the parent continuation as async tasks.
      const cutRunIds = new Set(runs.map((run) => run.id));
      for (const task of projection.subagents ?? []) {
        if (
          task.origin !== "app_owned" ||
          task.runId === null ||
          !cutRunIds.has(task.runId) ||
          task.completionWake !== "settled_only" ||
          !isOrchestrationV2WorkActive(task.status)
        )
          continue;
        events.push({
          id: yield* allocateEventId(),
          type: "subagent.updated",
          threadId: projection.thread.id,
          runId: task.runId,
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: { ...task, completionWake: "always", updatedAt: now },
        });
      }
      const recoveredNonterminalRunIds = new Set(
        [...runs, ...resentRuns.filter((run) => run.status === "preparing")].map((run) => run.id),
      );
      // Past this point nothing belongs to a run this pass cut: the rest ends leftover state.
      const cutRunEventCount = events.length;
      const cancelledStaleNodeIds = new Set<string>();
      for (const item of projection.turnItems ?? []) {
        if (item.runId !== null && recoveredNonterminalRunIds.has(item.runId)) {
          continue;
        }
        if (!isBackgroundCapableTurnItemType(item.type)) {
          continue;
        }
        if (!isNonterminalTurnItemStatus(item.status) || isAppOwnedDelegationItem(item)) {
          continue;
        }
        const providerInstanceId = resolveStaleBackgroundItemProviderInstanceId(item, projection);
        // The step of a held message's preparation: not agent work, and its node starts later.
        const heldPreparation = retryableRuns.some(
          (run) => run.id === item.runId && run.status === "preparing",
        );
        if (!heldPreparation) recordCancelledBackgroundItem(item);
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null || item.nodeId === undefined ? {} : { nodeId: item.nodeId }),
          providerInstanceId,
          occurredAt: now,
          payload: cancelledItem(item, now),
        });
        if (!heldPreparation && item.nodeId !== null && item.nodeId !== undefined) {
          const staleItemNode = projection.nodes.find(
            (candidate) =>
              candidate.id === item.nodeId && isNonterminalTurnItemStatus(candidate.status),
          );
          if (staleItemNode !== undefined && !cancelledStaleNodeIds.has(staleItemNode.id)) {
            cancelledStaleNodeIds.add(staleItemNode.id);
            events.push({
              id: yield* allocateEventId(),
              type: "node.updated",
              threadId: projection.thread.id,
              ...(item.runId === null ? {} : { runId: item.runId }),
              nodeId: staleItemNode.id,
              providerInstanceId,
              occurredAt: now,
              payload: { ...staleItemNode, status: "cancelled", completedAt: now },
            });
          }
        }
      }
      // No provider process survives the server; open native subagents can never report completion.
      for (const subagent of projection.subagents ?? []) {
        events.push(
          ...(yield* endOrphanedNativeSubagent({
            projection,
            subagentId: subagent.id,
            status: "cancelled",
            now,
            emitted: events,
            allocateEventId,
          })),
        );
      }
      // Native subagent threads have no runs to settle their runless root turns.
      events.push(
        ...(yield* endRunlessRootTurns({
          threadId: projection.thread.id,
          providerInstanceId: projection.thread.providerInstanceId,
          projection,
          status: "cancelled",
          now,
          emitted: events,
          allocateEventId,
        })),
      );
      // A cut turn's own command joins a note that is sent anyway. It adds none by itself: that
      // would turn the provider's own continuation of the cut turn into a plain prompt.
      for (const item of cutCommands) {
        const awaitingId = awaitingProviderThreadId(item, projection.runs);
        if (awaitingId == null) continue;
        const providerThread = (projection.providerThreads ?? []).find(
          (candidate) => candidate.id === awaitingId,
        );
        if (
          cancelledBackgroundWork.has(awaitingId) ||
          (providerThread?.ownerNodeId === null &&
            providerThreadHasPendingBackgroundTasks(providerThread))
        )
          recordCancelledBackgroundItem(item);
      }
      for (const providerThread of projection.providerThreads ?? []) {
        const needsIdle = providerThread.status === "active";
        const needsRosterClear = providerThreadHasPendingBackgroundTasks(providerThread);
        if (!needsIdle && !needsRosterClear) {
          continue;
        }
        if (providerThread.ownerNodeId === null) {
          for (const task of providerThread.pendingBackgroundTasks ?? []) {
            // A subagent already recorded covers the shells it started.
            if (
              cancelledBackgroundNativeIds.has(task.taskId) ||
              (task.parentTaskId !== undefined &&
                cancelledBackgroundNativeIds.has(task.parentTaskId))
            )
              continue;
            cancelledBackgroundNativeIds.add(task.taskId);
            recordCancelledBackgroundWork(providerThread.id, cancelledRosterTaskWork(task));
          }
        }
        events.push({
          id: yield* allocateEventId(),
          type: "provider-thread.updated",
          threadId: projection.thread.id,
          driver: providerThread.driver,
          providerInstanceId: providerThread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...providerThread,
            status: needsIdle ? "idle" : providerThread.status,
            pendingBackgroundTasks: [],
            ...(providerThread.driver === "cursor" && needsRosterClear
              ? {
                  unconfirmedBackgroundTasks: [
                    ...(providerThread.unconfirmedBackgroundTasks ?? []),
                    ...(providerThread.pendingBackgroundTasks ?? []).map(
                      ({ taskId, runId, attemptId }) => ({ taskId, runId, attemptId }),
                    ),
                  ],
                }
              : {}),
            updatedAt: now,
          },
        });
      }
      for (const session of projection.providerSessions.filter(
        (candidate) =>
          (candidate.status !== "stopped" && candidate.status !== "error") ||
          (candidate.status === "error" && (candidate.extensionStatuses?.length ?? 0) > 0),
      )) {
        events.push({
          id: yield* allocateEventId(),
          type: "provider-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: session.providerInstanceId,
          occurredAt: now,
          payload: {
            ...session,
            status: session.status === "error" ? "error" : "stopped",
            ...(session.extensionStatuses === undefined ? {} : { extensionStatuses: [] }),
            updatedAt: now,
            lastError: session.status === "error" ? session.lastError : null,
          },
        });
      }
      for (const [providerThreadId, work] of cancelledBackgroundWork) {
        const noteRun = latestStartedRun(projection.runs, providerThreadId);
        if (noteRun === undefined) continue;
        // Use a separate event; stale run snapshots can overwrite intervening lifecycle changes.
        events.push({
          id: yield* allocateEventId(),
          type: "run.background-work-cancelled",
          threadId: projection.thread.id,
          runId: noteRun.id,
          providerInstanceId: noteRun.providerInstanceId,
          occurredAt: now,
          payload: {
            runId: noteRun.id,
            restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
              noteRun.restartCancelledBackgroundWork ?? [],
              work,
            ),
          },
        });
      }
      let processLossCount = 1;
      let waitingRuns: ReturnType<typeof restartQueue> = {};
      if (continuationRun && !isSettledRun(continuationRun)) {
        const previous = yield* previousContinuation(projection.thread.id, continuationRun);
        // Normal upgrades must not exhaust an unfinished turn's crash allowance.
        processLossCount += previous?.processLossCount ?? 0;
        waitingRuns = restartQueue(queuedRuns, previous);
      }
      const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = continuationRun
        ? [
            {
              id: `effect:restart-continuation:${continuationRun.id}`,
              commandId,
              threadId: projection.thread.id,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: continuationRun.id,
                processLossCount,
                ...waitingRuns,
              },
            },
          ]
        : [];
      const stoppedSessions = projection.providerSessions.filter(
        (candidate) => candidate.status !== "stopped" && candidate.status !== "error",
      ).length;
      let retiredEffects: number;
      let cancelledEffectIds: ReadonlyArray<string> = [];
      if (events.length === 0) {
        const retiredEffectIds = yield* outbox
          .cancelUnsettled({
            threadId: projection.thread.id,
            effectTypes: EffectOutbox.PROCESS_BOUND_EFFECT_TYPES,
            keepEffectIds,
            preserveSteerBatchRestorations: true as const,
            reason: detail,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause: { detail, cause },
                }),
            ),
          );
        cancelledEffectIds = retiredEffectIds;
        retiredEffects = retiredEffectIds.length;
      } else {
        const input = {
          commandId,
          threadId: projection.thread.id,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: events.map((event, index) =>
            index < cutRunEventCount ? event : { ...event, cleanup: true as const },
          ),
          effects,
          cancelUnsettledEffects: {
            effectTypes: EffectOutbox.PROCESS_BOUND_EFFECT_TYPES,
            keepEffectIds,
            preserveSteerBatchRestorations: true as const,
            reason: detail,
          },
        };
        const result = yield* (
          resends.length === 0
            ? eventSink.commitCommand(input)
            : commitRecoveryResends(eventSink, outbox, input, resends)
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "reconcile",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
        retiredEffects = result.cancelledEffectCount;
      }
      return {
        resumeHandoff: handoffResume !== undefined,
        terminalizedRuns: runs.length,
        stoppedSessions,
        closedRequests: requests.length,
        retiredEffects,
        cancelledEffectIds,
      };
    },
  );

  const reconcile = Effect.fn("ProviderRuntimeRecoveryService.reconcile")(function* (
    trigger: "startup" | "shutdown",
  ) {
    if (trigger === "startup" && Option.isSome(launches)) {
      // Check the current allowance before resending a parked child on this instance.
      const now = yield* DateTime.now;
      const limited = yield* projections
        .getLimitRecoveryCandidates({
          now,
          autoResume: false,
          snooze: false,
          activeLimitsOnly: true,
        })
        .pipe(
          Effect.mapError(
            (cause) => new ProviderRuntimeRecoveryError({ operation: "read-projections", cause }),
          ),
        );
      for (const thread of limited) {
        yield* launches.value.observe(thread.providerInstanceId, {
          resetAt: thread.usageLimitResetAt ?? null,
          model: thread.latestRunModel,
          updatedAt: thread.latestRunCompletedAt ?? thread.updatedAt,
        });
      }
    }
    const continueAfterRestart = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const threadIds = yield* projections
      .getRecoveryThreadIds("runtime")
      .pipe(
        Effect.mapError(
          (cause) => new ProviderRuntimeRecoveryError({ operation: "read-projections", cause }),
        ),
      );
    // Close claim fences before looking for retained proof that no worker took the start.
    const outboxReconciliation = yield* outbox.reconcileAfterProcessLoss.pipe(
      Effect.mapError(
        (cause) => new ProviderRuntimeRecoveryError({ operation: "drain-outbox", cause }),
      ),
    );
    if (trigger === "startup" && Option.isSome(sql) && Option.isSome(orchestrator)) {
      yield* recoverLiveAnswerDelivery(sql.value, orchestrator.value.dispatch).pipe(
        Effect.mapError(
          (cause) => new ProviderRuntimeRecoveryError({ operation: "reconcile", cause }),
        ),
      );
    }
    const handoffThreads: ThreadId[] = [];
    let terminalizedRuns = 0;
    let stoppedSessions = 0;
    let closedRequests = 0;
    let retiredEffects = 0;
    const stoppedThisPass = new Map<string, RecoverySession>();
    const grouped = trigger === "shutdown" && threadIds.length > 1;
    const groupSize = grouped ? 32 : 1;
    for (let offset = 0; offset < threadIds.length; offset += groupSize) {
      const cancelledEffectIds: string[] = [];
      const group = threadIds.slice(offset, offset + groupSize);
      const checkedCheckouts = new Map<ThreadId, ReadonlyMap<string, CheckedPreparedCheckout>>();
      // Checkout observation can await Git. The writer only compares its durable evidence.
      if (
        continueAfterRestart !== null &&
        proveRecoveryUnsent !== undefined &&
        Option.isSome(preparedCheckout)
      )
        for (const threadId of group)
          checkedCheckouts.set(threadId, yield* preparedCheckout.value.preflight(threadId));
      // Read and decide on the writer so shared sessions see earlier updates in this group.
      const reconcileGroup = Effect.gen(function* () {
        for (const threadId of group) {
          const reconciled = yield* Effect.gen(function* () {
            const readProjection = projections.getRuntimeRecoveryProjection(threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderRuntimeRecoveryError({
                    operation: "read-projections",
                    threadId,
                    cause,
                  }),
              ),
            );
            let projection = yield* readProjection;
            const enabled =
              continueAfterRestart !== null &&
              resolveProjectSettings(continueAfterRestart, projection.thread.projectId).settings
                .continueThreadsAfterServerUpdate;
            const reconcileCurrent = () =>
              reconcileProjection(
                projection,
                trigger,
                enabled,
                stoppedThisPass,
                checkedCheckouts.get(threadId),
              );
            const needsProofSnapshot =
              !grouped &&
              Option.isSome(sql) &&
              projection.runs.some(
                (run) =>
                  (run.status === "starting" || run.status === "preparing") && neverStarted(run),
              );
            // Read retained evidence and publish its replacement on the same SQL snapshot.
            const result = yield* needsProofSnapshot
              ? eventSink.withProviderBatch(
                  Effect.gen(function* () {
                    projection = yield* readProjection;
                    return yield* reconcileCurrent();
                  }),
                )
              : reconcileCurrent();
            return { projection, result };
          }).pipe(
            // One undecodable row must not stop the other threads, or the server, from starting.
            // A failing database still does. A thread's events are written after its last read.
            Effect.catchIf(isUnreadableThread, (cause) =>
              Effect.logWarning("Skipped an unreadable thread during runtime recovery", {
                threadId,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          );
          if (reconciled === undefined) continue;
          const { projection, result } = reconciled;
          if (result.resumeHandoff) handoffThreads.push(threadId);
          for (const session of projection.providerSessions) {
            if (session.status !== "stopped" && session.status !== "error") {
              stoppedThisPass.set(session.id, session);
            }
          }
          cancelledEffectIds.push(...result.cancelledEffectIds);
          terminalizedRuns += result.terminalizedRuns;
          stoppedSessions += result.stoppedSessions;
          closedRequests += result.closedRequests;
          retiredEffects += result.retiredEffects;
        }
      });
      yield* (grouped ? eventSink.withProviderBatch(reconcileGroup) : reconcileGroup).pipe(
        Effect.mapError((cause) =>
          isProviderRuntimeRecoveryError(cause)
            ? cause
            : new ProviderRuntimeRecoveryError({ operation: "reconcile", cause }),
        ),
      );
      // Eventless outbox cancellations also wait for the group's durable commit.
      if (cancelledEffectIds.length > 0) yield* outbox.signalCancellations(cancelledEffectIds);
    }
    if (trigger === "startup" && Option.isSome(orchestrator)) {
      for (const threadId of handoffThreads)
        yield* orchestrator.value
          .advanceHandoffQueue(threadId)
          .pipe(Effect.ignore({ log: "Warn" }));
    }
    if (trigger === "startup" && Option.isSome(orphanedRunRecords)) {
      // Best effort: records it cannot close stay open, as they were before.
      yield* orphanedRunRecords.value.closeAtStartup.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to close orphaned run records", { cause }),
        ),
      );
    }
    // After the loop: a live thread sharing a session reads whether it was open. Also after the
    // closures above, which find a turn's open items through the turn while it is still open.
    if (trigger === "startup") {
      yield* projections.endDeletedThreadProviderWork.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to end the provider work of deleted threads", { cause }),
        ),
      );
    }
    return {
      terminalizedRuns,
      stoppedSessions,
      closedRequests,
      retiredEffects: retiredEffects + outboxReconciliation.cancelled,
      requeuedEffects: outboxReconciliation.requeued,
    } satisfies ProviderRuntimeReconciliationSummary;
  });

  const prepareForShutdown = Effect.gen(function* () {
    const enabled = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!enabled) return;
    const enabledProjects = Object.entries(enabled.projectSettingsOverrides)
      .filter(([, overrides]) => overrides.continueThreadsAfterServerUpdate === true)
      .map(([id]) => id);
    if (!enabled.continueThreadsAfterServerUpdate && enabledProjects.length === 0) return;
    const disabledProjects = Object.entries(enabled.projectSettingsOverrides)
      .filter(([, overrides]) => overrides.continueThreadsAfterServerUpdate === false)
      .map(([id]) => id);
    const threadIds = yield* projections.getRecoveryThreadIds(
      "restart-continuations",
      enabled.continueThreadsAfterServerUpdate
        ? { exclude: disabledProjects }
        : { include: enabledProjects },
    );
    yield* Effect.forEach(
      threadIds,
      (threadId) =>
        Effect.gen(function* () {
          const projection = yield* projections.getRuntimeRecoveryProjection(threadId);
          if (
            !resolveProjectSettings(enabled, projection.thread.projectId).settings
              .continueThreadsAfterServerUpdate
          )
            return;
          const run = restartContinuationRun(projection, yield* DateTime.now);
          if (!run) return;
          const waitingRuns = isSettledRun(run)
            ? {}
            : restartQueue(
                projection.runs,
                // Without a paused run there is nothing for an earlier record to explain.
                projection.runs.some((queued) => queued.status === "queued" && queued.queueHeld)
                  ? yield* previousContinuation(threadId, run)
                  : undefined,
              );
          const commandId = CommandId.make(`command:restart-prepare:${run.id}`);
          yield* eventSink.writeWithEffects({
            commandId,
            events: [],
            effects: [
              {
                id: `effect:restart-continuation:${run.id}`,
                commandId,
                threadId,
                request: {
                  type: "provider-runtime.continue",
                  sourceRunId: run.id,
                  processLossCount: 0,
                  ...waitingRuns,
                },
              },
            ],
          });
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to prepare a restart continuation", { threadId, cause }),
          ),
        ),
      // Leave room in the four-reader pool for other shutdown reads.
      { concurrency: 2, discard: true },
    );
  }).pipe(
    Effect.withSpan("ProviderRuntimeRecoveryService.prepareForShutdown"),
    Effect.mapError((cause) => new ProviderRuntimeRecoveryError({ operation: "reconcile", cause })),
  );

  const recover = Effect.gen(function* () {
    return (yield* reconcile("startup")) satisfies ProviderRuntimeRecoverySummary;
  });

  return ProviderRuntimeRecoveryService.of({ reconcile, prepareForShutdown, recover });
});

export const layer = Layer.effect(ProviderRuntimeRecoveryService, make);
