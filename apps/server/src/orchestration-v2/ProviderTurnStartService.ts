import {
  CommandId,
  RunId,
  RunAttemptId,
  NodeId,
  ThreadId,
  type CheckpointId,
  type MessageId,
  type ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type { StartBlocker } from "@t3tools/contracts/jones/queuedRunHold";
import {
  WORKSPACE_MISSING_ERROR_CODE,
  missingWorkspaceMessage,
  findProviderHandoffAtRewindBoundary,
  latestProviderTurnForAttempt,
  idleCompactionOf,
  isCompactionCommandMessage,
  isDelegatedAppThread,
  isDeliveredProviderTurn,
  parseGoalCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2AppThread,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  RUN_STOPPED_BY_USER_REASON,
} from "@t3tools/contracts/orchestrationV2";
import { isWriterRetirementWaitExpired } from "../jones/providerRetirement/admissionWait.ts";
import { withStartFailureDiagnostic } from "../jones/provider/startFailureDiagnostics.ts";
import * as CodexAuto from "../jones/accountRouting/codexPrePromptFailover.ts";
import { retryPrePromptStartRefusalOnce } from "../jones/provider/prePromptStartRetry.ts";
import * as WorkspaceProvenance from "../jones/workspaceLifecycle/Provenance.ts";
import * as ConversationPolicy from "../jones/conversationWorkspace/ConversationPolicy.ts";
import { prepareConversationTurn } from "../jones/conversationWorkspace/prepareConversationTurn.ts";
import * as PlannedUpdateContinuity from "../jones/updates/PlannedUpdateContinuityService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderSwitchService from "./ProviderSwitchService.ts";
import {
  CurrentEffectClaim,
  EffectClaimLost,
  findEffectClaimLost,
  guardClaim,
} from "../jones/workspaceLifecycle/ActiveEffectClaim.ts";
import { WorkspaceLifecycle as WorkspaceLifecycleService } from "../jones/workspaceLifecycle/WorkspaceLifecycle.ts";
import { withOperation } from "../jones/workspaceLifecycle/NativeOperation.ts";
import * as WorkspaceLifecycle from "../jones/workspaceLifecycle/NativeBoundary.ts";
import { findProviderControlOutcomeUnknown } from "@t3tools/provider-core/server/jones/providerControlOutcome";
import { appFailureCodeFromCause } from "../jones/orchestration/appFailureReason.ts";
import { findSteerFailure } from "../jones/orchestration/LateSteer.ts";
import * as PreSessionFailure from "../jones/workspaceRecreation/PreSessionFailure.ts";
import * as CheckoutRecreation from "../jones/workspaceRecreation/Runtime.ts";
import * as CheckoutRecovery from "../jones/workspaceRecreation/Recovery.ts";
import * as WaitingWake from "../jones/workspaceRecreation/WaitingWake.ts";
import * as ParkedStart from "../jones/orchestration/ParkedStart.ts";
import * as ProjectRootRecovery from "../jones/projectRootRecovery/ProjectRootRecovery.ts";
import { buildUserInputRequestRecord } from "../jones/orchestration/userInputRequestRecord.ts";
import * as WorkspaceDuty from "../jones/workspaceRetirement/Duty.ts";
import * as TaskContinuationStore from "../jones/taskContinuation/TaskContinuationStore.ts";
import { requirementFor, loadedSessionMatches } from "../jones/taskContinuation/guard.ts";
import {
  ExecutionSessionRevalidationError,
  ExecutionSessionRevalidationUnavailableError,
  prepareExecutionSession,
} from "../jones/threadConfiguration/prepareExecutionSession.ts";
import { isWorkModeKeepWarm, workModeProviderPrompt } from "../jones/provider/workModePrompt.ts";
import { IngressProvenanceService } from "../jones/ingressProvenance/IngressProvenanceService.ts";
import { continuationPrompt } from "../jones/updates/continuationPrompt.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as NativeProvider from "../jones/nativeCreation/NativeCreationProviderGuard.ts";
import type { NativeCreationWholeOperationEvidence } from "../jones/nativeCreation/NativeCreationExecutionTypes.ts";
import * as StartRefusals from "../jones/startRefusal/Store.ts";
import * as RestartPreparation from "../jones/orchestration/RestartPreparation.ts";
import * as StartAdmission from "../jones/provider/StartAdmission.ts";
import { RequiredNativeSession } from "../jones/taskContinuation/requiredNativeSession.ts";
import * as GoalContinuity from "../jones/goals/continuity/GoalContinuity.ts";
import {
  continuityAdmissionRefusal,
  continuityHeldMessage,
  continuityRecoveryCapability,
} from "../jones/goals/continuity/admission.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ControlAdmission from "../jones/orchestration/ControlAdmission.ts";
import { nativeConversationMustBePreserved } from "../jones/goals/preserveGoalConversation.ts";
import {
  startFailureCauseMessage,
  unstartedFailure,
} from "../jones/provider/startFailureMessage.ts";
import { findTransferRefusal } from "../jones/providerRetirement/transferPreflight.ts";
import {
  CodexPendingStartStop,
  CodexQueuedStartStop,
} from "../jones/provider/codex/CodexLateStartRecovery.ts";
import {
  CodexInlineHistoryStart,
  codexUnconfirmedStoppedRuns,
  makeCodexHistoryDeliveryPersistence,
  promptWasNotApplied,
} from "../jones/provider/codex/HistoryDeliveryOutcome.ts";
import {
  classifyCodexManagedError,
  isCodexRejectedAudioInput,
} from "../provider/CodexManagedErrors.ts";
import {
  modelSelectionsEqual,
  codexModelFamily,
  normalizeModelSlug,
  getConfiguredReasoningEffort,
} from "@t3tools/shared/model";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ServerConfig from "../config.ts";
import {
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
} from "./Adapters/ClaudeAdapterSupport.ts";
import { withTurnStartReservation, withWorkspaceLeases } from "../workspace/workspaceLease.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  makeFindRemovedWorktree,
  makeRestoreMissingWorktree,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import { makeClassifyManagedWorktreePath } from "../worktreesDirectory.ts";
import type * as TaskFolders from "../workspace/TaskFolders.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import {
  backgroundCompactionApplyReason,
  backgroundCompactionMatches,
  backgroundCompactionTokenCounts,
  providerThreadUsageByRun,
  type PreparedBackgroundCompaction,
} from "./BackgroundCompaction.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import { canForkBusySourceNatively, isActiveRun } from "./CommandPolicy.ts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "./contextBoundary.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffBudget,
  handoffWindow,
  attachmentTokenAllowance,
  estimateTextTokens,
  compactionSinceUsage,
  contextUsageForHandoff,
  historicalMessage,
  latestNativeContextUsage,
} from "@t3tools/provider-core/server/handoffBudget";
import {
  ContextHandoffDeliveryUncertainError,
  deliverContextHandoffs,
  groupedCommandName,
  isSlashCommandMessage,
  scheduledResponseContext,
} from "./ContextHandoffDelivery.ts";
import {
  authorPortableHandoff,
  revalidatePortableHandoffs,
} from "../jones/provider/codex/AuthorPortableHandoff.ts";
import { deliverWithHandoffRecovery } from "../jones/provider/codex/ContextHandoffRecovery.ts";
import { isProviderCommand, outputInstructions } from "./runOutput.ts";
import { canSuggestPrompt } from "@t3tools/provider-core/server/promptSuggestion";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { restartSteerPrompt } from "./restartSteerPrompt.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  ContextHandoffBackgroundWorkError,
  knownProviderFailureMessage,
  makeProviderFailure,
} from "@t3tools/provider-core/server/failure";
import { SNOOZED_WAKE_NOTE } from "./pullRequestWatch.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  stoppedRunIdsOnProviderThread,
  pendingStoppedDelegatedTasks,
  pendingStoppedPullRequestWatches,
  previousTurnInterruptedOnFailure,
  SERVER_FAILURE_INTERRUPT_NOTE,
  restartCancelledBackgroundWorkNote,
  restoreDroppedRestartNotes,
  stoppedDelegatedTasksNote,
  stoppedPullRequestWatchesNote,
} from "./RestartBackgroundNote.ts";

export class ProviderTurnStartError extends Schema.TaggedError<ProviderTurnStartError>()(
  "ProviderTurnStartError",
  {
    runId: RunId,
    cause: Schema.optional(Schema.Defect()),
    attemptId: Schema.optional(RunAttemptId),
    rootNodeId: Schema.optional(NodeId),
  },
) {}

const isContextHandoffDeliveryUncertain = Schema.is(ContextHandoffDeliveryUncertainError);

class WorktreeSetupScriptFailedError extends Schema.TaggedError<WorktreeSetupScriptFailedError>()(
  "WorktreeSetupScriptFailedError",
  { worktreePath: Schema.String, exitCode: Schema.NullOr(Schema.Number) },
) {
  override get message(): string {
    return `Setup script exited with ${this.exitCode ?? "no exit code"} in '${this.worktreePath}'.`;
  }
}

/** Runs that ended without completing: their provider turn may still project as running. */
const NON_COMPLETING_TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

function abandonedProviderTurns(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
) {
  const attemptsByRun = Map.groupBy(projection.attempts, (attempt) => attempt.runId);
  const abandonedRuns = new Map<string | null, OrchestrationV2Run>();
  for (const previous of projection.runs) {
    if (
      previous.ordinal >= run.ordinal ||
      previous.providerThreadId !== providerThreadId ||
      !NON_COMPLETING_TERMINAL_RUN_STATUSES.has(previous.status)
    ) {
      continue;
    }
    if (previous.activeAttemptId !== null) {
      abandonedRuns.set(previous.activeAttemptId, previous);
    }
    for (const attempt of attemptsByRun.get(previous.id) ?? []) {
      abandonedRuns.set(attempt.id, previous);
    }
  }
  return projection.providerTurns.flatMap((turn) => {
    const previous = abandonedRuns.get(turn.runAttemptId);
    return turn.providerThreadId === providerThreadId &&
      turn.status === "running" &&
      previous !== undefined
      ? [{ turn, run: previous }]
      : [];
  });
}

/**
 * A turn sent before Stop can be stored after a later attempt starts. Each started attempt after
 * the newest one with a stored turn may still store one, so it keeps an ordinal of its own.
 */
function nextProviderTurnOrdinal(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
  attemptId: OrchestrationV2RunAttempt["id"],
) {
  const turns = projection.providerTurns.filter(
    (turn) => turn.providerThreadId === providerThreadId,
  );
  const storedAttemptIds = new Set(turns.map((turn) => turn.runAttemptId));
  const runOrdinals = new Map(projection.runs.map((run) => [run.id, run.ordinal]));
  const ordinalOf = (attempt: OrchestrationV2RunAttempt) => runOrdinals.get(attempt.runId) ?? 0;
  const started = projection.attempts
    .filter(
      (attempt) =>
        attempt.providerThreadId === providerThreadId &&
        attempt.id !== attemptId &&
        attempt.startedAt !== null,
    )
    .toSorted((a, b) => ordinalOf(a) - ordinalOf(b) || a.attemptOrdinal - b.attemptOrdinal);
  const unstored =
    started.length - 1 - started.findLastIndex((attempt) => storedAttemptIds.has(attempt.id));
  return Math.max(0, ...turns.map((turn) => turn.ordinal)) + 1 + unstored;
}

/**
 * The run whose ready end checkpoint is still the baseline before `run`: the last run, when every
 * run since is a queued message steered into it while it ran, after anything that message did.
 */
export const findBaselineSourceOrdinal = Effect.fn("findBaselineSourceOrdinal")(function* (
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: Pick<OrchestrationV2Run, "ordinal">,
  readPrompt: (messageId: MessageId) => Effect.Effect<OrchestrationV2TurnItem | null>,
  readCheckpoints: (
    id: CheckpointId,
  ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "checkpoints">>,
) {
  const owners: Array<RunId | null> = [];
  // Runs come in ordinal order; a missing ordinal is a queued run that started late.
  let index = runs.findLastIndex((candidate) => candidate.ordinal < run.ordinal);
  for (let ordinal = run.ordinal - 1; runs[index]?.ordinal === ordinal; ordinal -= 1, index -= 1) {
    const previous = runs[index]!;
    const prompt =
      previous.status === "cancelled" && previous.checkpointId === null
        ? yield* readPrompt(previous.userMessageId)
        : null;
    if (prompt?.type === "user_message" && prompt.inputIntent === "promoted_queued_to_steer") {
      owners.push(prompt.runId);
      continue;
    }
    const [checkpoint] =
      owners.length > 0 &&
      owners.every((owner) => owner === previous.id) &&
      previous.checkpointId !== null &&
      ["completed", "interrupted", "cancelled"].includes(previous.status)
        ? (yield* readCheckpoints(previous.checkpointId)).checkpoints
        : [];
    return checkpoint?.status === "ready" &&
      checkpoint.runId === previous.id &&
      checkpoint.appRunOrdinal === ordinal
      ? ordinal
      : undefined;
  }
  return undefined;
});

const CUT_TURN_SETTLED = "cut-turn-settled" as const;
const EARLIER_TURN_ENDED = "earlier-turn-ended" as const;
const RETRY_ADMISSION = "retry-admission" as const;
const NATIVE_FORK_PENDING = "native-fork-pending" as const;

/**
 * Runs a start's native fork in the caller's scope. Copying a long conversation takes minutes and
 * does not touch the checkout, so a slow one outlives the start, which gives up its checkout lease
 * and picks the same copy up when it starts again.
 */
const makeNativeFork = Effect.fnUntraced(function* (
  holdForTurnStart: ProviderSessionManager.ProviderSessionManagerV2Shape["holdForTurnStart"],
) {
  type Session = ProviderAdapter.ProviderAdapterSessionRuntime;
  type Fork = ReturnType<Session["forkThread"]>;
  const scope = yield* Effect.scope;
  let current:
    | {
        readonly session: Session;
        readonly result: Deferred.Deferred<Effect.Success<Fork>, Effect.Error<Fork>>;
        readonly fiber: Fiber.Fiber<unknown, unknown>;
      }
    | undefined;
  return {
    acknowledge: undefined as Effect.Effect<void> | undefined,
    isFor: (session: Session) => current?.session === session,
    /** None while the copy is still being made. */
    run: Effect.fnUntraced(function* (
      session: Session,
      hold: Parameters<typeof holdForTurnStart>[0],
      fork: Fork,
    ) {
      if (current?.session !== session) {
        if (current !== undefined) yield* Fiber.interrupt(current.fiber);
        const result = yield* Deferred.make<Effect.Success<Fork>, Effect.Error<Fork>>();
        // The session must not be released as idle before the start picks the copy up.
        const fiber = yield* holdForTurnStart(
          hold,
          fork.pipe(
            Effect.onExit((exit) => Deferred.done(result, exit)),
            Effect.andThen(Effect.never),
          ),
        ).pipe(Effect.forkIn(scope));
        current = { session, result, fiber };
      }
      const { result, fiber } = current;
      const settled = yield* Deferred.await(result).pipe(
        Effect.result,
        Effect.timeoutOption("5 seconds"),
      );
      if (Option.isSome(settled)) yield* Fiber.interrupt(fiber);
      return settled;
    }),
    settled: Effect.suspend(() =>
      current === undefined ? Effect.void : Deferred.await(current.result).pipe(Effect.exit),
    ),
  };
});

/**
 * The latest cancelled or interrupted turn when no adapter said whether it kept the request. Later
 * runs whose request the provider never got are passed over, since a session carries a stopped
 * request into the next turn and anything they carried was lost with them.
 */
function unsettledStoppedProviderTurn(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  run: Pick<OrchestrationV2Run, "ordinal">,
  providerThread: Pick<OrchestrationV2ProviderThread, "id" | "nativeThreadRef">,
) {
  const previousRuns = projection.runs
    .filter(
      (candidate) =>
        candidate.ordinal < run.ordinal &&
        candidate.providerThreadId === providerThread.id &&
        candidate.startedAt !== null,
    )
    .toSorted((left, right) => right.ordinal - left.ordinal);
  for (const previous of previousRuns) {
    const turn =
      previous.activeAttemptId === null
        ? undefined
        : projection.providerTurns.findLast(
            (candidate) =>
              candidate.runAttemptId === previous.activeAttemptId &&
              candidate.providerThreadId === providerThread.id,
          );
    if (turn === undefined || !isDeliveredProviderTurn(turn)) continue;
    const nativeTurnId = turn.nativeTurnRef?.nativeId;
    if (
      (previous.status !== "cancelled" && previous.status !== "interrupted") ||
      nativeTurnId == null ||
      (turn.status !== "cancelled" && turn.status !== "interrupted") ||
      (turn.nativeThreadRef !== undefined &&
        turn.nativeThreadRef.nativeId !== providerThread.nativeThreadRef?.nativeId)
    )
      return undefined;
    return { run: previous, turn, nativeTurnId };
  }
  return undefined;
}

export const isProviderTurnStartError = Schema.is(ProviderTurnStartError);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isProviderAdapterTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
const isHeldStartAdmission = (error: unknown) =>
  isProviderAdapterProtocolError(error) && Predicate.isTagged(error.cause, "ControlAdmissionHeld");
const isControlAdmissionHeld = Schema.is(ControlAdmission.ControlAdmissionHeld);
function retainedControlHold(error: unknown): ControlAdmission.ControlAdmissionHeld | undefined {
  // Local publication wraps the control refusal in runtime binding and lookup errors.
  for (let depth = 0; depth < 12; depth++) {
    if (isControlAdmissionHeld(error)) return error;
    if (typeof error !== "object" || error === null || !("cause" in error)) return undefined;
    error = error.cause;
  }
  return undefined;
}
const isProviderAdapterOpenSessionError = Schema.is(
  ProviderAdapter.ProviderAdapterOpenSessionError,
);

/**
 * Claude refuses these before it reads the prompt: replacing a process running background work,
 * launch arguments whose appended system prompt or settings cannot be read, or MCP registration
 * that never answers while the query opens. A query that ends before the turn attaches (such as a
 * rejected resume point) never received the prompt either.
 */
const PROMPT_REFUSAL_TAGS = [
  "ClaudeBackgroundWorkBlocksQueryReplacementError",
  "ClaudeAppendSystemPromptFileError",
  "ClaudeAppendSystemPromptMissingValueError",
  "ClaudeSettingsLaunchArgError",
  "ClaudeMcpRegistrationTimeoutError",
] as const;

const refusedBeforePrompt = (error: unknown): boolean =>
  PROMPT_REFUSAL_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (isProviderAdapterTurnStartError(error) && error.refusedBeforePrompt === true) ||
  (isProviderAdapterProtocolError(error) &&
    error.driver === CLAUDE_PROVIDER &&
    error.detail === CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL) ||
  (Predicate.hasProperty(error, "cause") && refusedBeforePrompt(error.cause));

// The provider may have acted on a request it never answered, so a retry could duplicate it.
const OUTCOME_UNKNOWN_TAGS = ["CodexAppServerUnresponsiveError"] as const;

const outcomeUnknown = (error: unknown): boolean =>
  OUTCOME_UNKNOWN_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (Predicate.hasProperty(error, "cause") && outcomeUnknown(error.cause));

// An ACP agent that restarted under a loaded thread reloads its session when the turn starts, before
// any prompt. A failed reload is a failed resume that surfaced after the run began.
const NATIVE_SESSION_LOAD_METHODS: ReadonlySet<unknown> = new Set([
  "session/load",
  "session/resume",
]);

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const isAcpTransportError = Schema.is(EffectAcpErrors.AcpTransportError);

const nativeSessionLoadFailed = (error: unknown): boolean =>
  ((isAcpRequestError(error) || isAcpTransportError(error)) &&
    NATIVE_SESSION_LOAD_METHODS.has(error.method)) ||
  (Predicate.hasProperty(error, "cause") && nativeSessionLoadFailed(error.cause));

/**
 * Whether a non-truncating provider's native session lost the conversation kept before `run`.
 * Rollback resets it: the newest accepted turn was rolled back (works without legacy-missing
 * native ids) or ran under another native id (rollback of runs the provider never accepted).
 */
const nativeSessionMissesKeptTurns = (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "attempts" | "providerTurns" | "contextHandoffs"
  >,
  providerThread: OrchestrationV2ProviderThread,
  run: OrchestrationV2Run,
  options?: { readonly allowPendingFreshSession?: boolean },
): boolean => {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined && options?.allowPendingFreshSession !== true) return false;
  const acceptedAttemptIds = new Set(
    projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const accepted = projection.attempts.filter((attempt) => acceptedAttemptIds.has(attempt.id));
  const runsById = new Map(projection.runs.map((source) => [source.id, source]));
  const ordinalOf = (attempt: OrchestrationV2RunAttempt) =>
    runsById.get(attempt.runId)?.ordinal ?? 0;
  const newest = accepted
    .filter((attempt) => attempt.providerThreadId === providerThread.id)
    .toSorted((a, b) => ordinalOf(a) - ordinalOf(b) || a.attemptOrdinal - b.attemptOrdinal)
    .at(-1);
  if (newest === undefined) return false;
  // Inherited fork history is kept even when every local run was rolled back.
  const keepsHistory =
    projection.thread.forkedFrom?.type === "run" ||
    accepted.some((attempt) => {
      const source = runsById.get(attempt.runId);
      return (
        source !== undefined && source.ordinal < run.ordinal && source.status !== "rolled_back"
      );
    });
  return (
    keepsHistory &&
    (runsById.get(newest.runId)?.status === "rolled_back" ||
      (newest.nativeThreadId !== undefined && newest.nativeThreadId !== nativeId)) &&
    !projection.contextHandoffs.some(
      (handoff) =>
        nativeId !== undefined &&
        handoff.toProviderThreadId === providerThread.id &&
        handoff.delivery?.nativeThreadId === nativeId &&
        handoff.delivery.status !== "pending",
    )
  );
};

const isExecutionSessionRevalidationUnavailable = Schema.is(
  ExecutionSessionRevalidationUnavailableError,
);
const isExecutionSessionRevalidationError = Schema.is(ExecutionSessionRevalidationError);

// Jones: lost worker custody and an unknown provider-control outcome are never
// retried by the start effect; retrying could reissue work the provider may own.
const terminalStartFailure = (error: unknown): boolean =>
  findEffectClaimLost(error) !== undefined ||
  findProviderControlOutcomeUnknown(error) !== undefined;

const isRestartThreadHeld = (cause: unknown): cause is RestartPreparation.RestartThreadHeld =>
  Predicate.isTagged(cause, "RestartThreadHeld");

/** Missing execution records cannot be repaired by retrying a start. */
export class ProviderTurnStartRunStateMissingError extends Schema.TaggedError<ProviderTurnStartRunStateMissingError>()(
  "ProviderTurnStartRunStateMissingError",
  {
    runId: RunId,
  },
) {}

export const isProviderTurnStartRunStateMissingError = Schema.is(
  ProviderTurnStartRunStateMissingError,
);

const ADMISSION_BLOCKERS = {
  restart_admission: "restart",
  continuity_unavailable: "continuity",
  continuity_held: "goal",
  control_held: "control",
} as const satisfies Record<string, StartBlocker>;

const startFailureMessage = (error: Error): string => {
  const nestedCause = "cause" in error ? error.cause : undefined;
  return knownProviderFailureMessage(error) ?? startFailureCauseMessage(error, nestedCause);
};

/** `unavailable`: the gates could not be read, which is not a refusal. */
export type StartAdmissionState = "open" | "closed" | "unavailable";

export const probeStartAdmission = Effect.fn("ProviderTurnStartService.probeStartAdmission")(
  function* (threadId: ThreadId) {
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const goalContinuity = yield* GoalContinuity.GoalContinuity;
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const controlAdmission = yield* ControlAdmission.ControlAdmission;
    const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
    const provider = projection.providerThreads.find(
      (candidate) =>
        candidate.id === projection.thread.activeProviderThreadId &&
        candidate.providerInstanceId === projection.thread.providerInstanceId,
    );
    if (
      provider === undefined ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null ||
      projection.thread.settledAt !== null
    )
      return "closed" as const;
    const environmentId = yield* environment.getEnvironmentId;
    const requirement = yield* goalContinuity.requirementFor(environmentId, threadId, "probe");
    const owner =
      provider.nativeThreadRef?.nativeId == null
        ? null
        : {
            environmentId,
            threadId,
            providerInstanceId: provider.providerInstanceId,
            providerThreadId: provider.id,
            driver: provider.nativeThreadRef.driver,
            nativeThreadId: provider.nativeThreadRef.nativeId,
          };
    if (continuityAdmissionRefusal(requirement, owner, false) !== undefined)
      return "closed" as const;
    yield* controlAdmission.assertOpen({
      instanceId: provider.providerInstanceId,
      threadId,
      nativeThreadId: provider.nativeThreadRef?.nativeId ?? null,
      producer:
        provider.providerSessionId === null ||
        provider.runtimeIdentity?.runtimeGeneration === undefined
          ? null
          : {
              instanceId: provider.providerInstanceId,
              providerSessionId: provider.providerSessionId,
              runtimeGeneration: provider.runtimeIdentity.runtimeGeneration,
            },
    });
    return "open" as const;
  },
  Effect.catchTags({
    ProjectionStoreThreadNotFoundError: () => Effect.succeed("closed" as const),
    ControlAdmissionHeld: () => Effect.succeed("closed" as const),
    GoalContinuityError: ({ reason }) =>
      Effect.succeed(reason === "unavailable" ? ("unavailable" as const) : ("closed" as const)),
  }),
  Effect.catchCause((cause) =>
    Effect.logWarning("Start admission could not be read", { cause }).pipe(
      Effect.as("unavailable" as const),
    ),
  ),
);

export interface ProviderTurnStartServiceV2Shape {
  readonly captureStartFailure?: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<
    (cause: unknown) => Effect.Effect<void, ProviderTurnStartError>,
    ProviderTurnStartError
  >;
  readonly startNative?: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly guard: NativeProvider.NativeProviderExecutionGuard;
  }) => Effect.Effect<NativeCreationWholeOperationEvidence, ProviderTurnStartError>;

  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly willRetry?: boolean;
    readonly launchSlot?: DelegateLaunches.LaunchSlot | undefined;
    /** No earlier try of this start can have reached the agent, so a refusal may wait. */
    readonly neverTried?: boolean;
  }) => Effect.Effect<void, ProviderTurnStartError>;
  readonly failStartingRun: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly rootNodeId: NodeId;
    readonly message?: string;
    readonly resetAt?: string;
    /** What failed the start. */
    readonly cause?: unknown;
    /** The source refused the handoff this start follows, so the start itself was never tried. */
    readonly neverTried?: boolean;
    /** Owner of a native thread that was never released; the next start releases it again. */
    readonly unreleasedProviderThread?: OrchestrationV2ProviderThread;
  }) => Effect.Effect<void, ProviderTurnStartError | ProviderTurnStartRunStateMissingError>;
}

type RunStartInput = Parameters<ProviderTurnStartServiceV2Shape["start"]>[0] & {
  readonly nativeCreationGuard?: NativeProvider.NativeProviderExecutionGuard;
  readonly expectedAttemptId?: RunAttemptId;
  readonly autoReplacement?: CodexAuto.Replacement;
};
type RunStart = (
  input: RunStartInput,
) => Effect.Effect<CodexAuto.Replacement | undefined, ProviderTurnStartError>;

export class ProviderTurnStartServiceV2 extends Context.Service<
  ProviderTurnStartServiceV2,
  ProviderTurnStartServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnStartService/ProviderTurnStartServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnStartServiceV2,
  never,
  | BackgroundCompactionService.BackgroundCompactions
  | DelegateLaunches.DelegateLaunches
  | CommandReceiptStoreV2
  | EffectOutbox.EffectOutboxV2
  | EventSink.EventSinkV2
  | ContextHandoffService.ContextHandoffServiceV2
  | IdAllocator.IdAllocatorV2
  | FileSystem.FileSystem
  | Path.Path
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | GitWorkflowService.GitWorkflowService
  | ProjectService.ProjectService
  | ProjectStore.ProjectStoreV2
  | ProjectSetupScriptRunner.ProjectSetupScriptRunner
  | ProviderAuthService.ProviderAuthService
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunExecutionService.RunExecutionServiceV2
  | RuntimePolicy.RuntimePolicyV2
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | TaskFolders.TaskFolders
  | ThreadWorktreeRestore
> = Layer.effect(
  ProviderTurnStartServiceV2,
  Effect.gen(function* () {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const codexAuto = yield* CodexAuto.make;
    const commandReceipts = yield* CommandReceiptStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const turnAnalytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
    const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const path = yield* Path.Path;
    const projects = yield* ProjectStore.ProjectStoreV2;
    // Jones: project root recovery needs the repository identity the project service reads.
    const projectService = yield* ProjectService.ProjectService;
    const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    // Optional so the orchestration core keeps running without the provider registry in tests.
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const providerAuth = yield* ProviderAuthService.ProviderAuthService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const continuationStore = yield* Effect.serviceOption(
      TaskContinuationStore.TaskContinuationStore,
    );
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
    const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
    const worktreeRestore = yield* ThreadWorktreeRestore;
    const checkoutRecovery = yield* CheckoutRecovery.make;
    const classifyManagedWorktreePath = yield* makeClassifyManagedWorktreePath;
    const restoreMissingWorktree = yield* makeRestoreMissingWorktree(
      worktreeRestore.markSetupPending,
    );
    const findRemovedWorktree = yield* makeFindRemovedWorktree();
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const selectionTransitions = yield* Effect.serviceOption(
      ProviderSwitchService.ProviderSwitchServiceV2,
    );
    const plannedContinuity = yield* Effect.serviceOption(
      PlannedUpdateContinuity.PlannedUpdateContinuity,
    );
    const conversations = yield* Effect.serviceOption(ConversationPolicy.ConversationPolicy);
    const instanceRegistry = yield* Effect.serviceOption(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
    );
    const admissionService = yield* Effect.serviceOption(StartAdmission.StartAdmission);
    const continuityService = yield* Effect.serviceOption(GoalContinuity.GoalContinuity);
    const environmentService = yield* Effect.serviceOption(
      ServerEnvironment.ServerEnvironmentIdentity,
    );
    const ingressProvenance = yield* Effect.serviceOption(IngressProvenanceService);
    const controlService = yield* Effect.serviceOption(ControlAdmission.ControlAdmission);
    const restartPreparation = yield* Effect.serviceOption(RestartPreparation.RestartPreparation);
    const startRefusals = yield* Effect.serviceOption(StartRefusals.StartRefusals);
    const captureProvenance = yield* WorkspaceProvenance.optionalCapture;
    const currentSettings = yield* ServerSettings.ServerSettingsService;
    const backgroundCompactions = yield* BackgroundCompactionService.BackgroundCompactions;
    const serverSettings = currentSettings;

    // Build draining callbacks outside startup scope so they cannot retain full thread history.
    const makeRunControls = (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: OrchestrationV2RunAttempt["id"];
      readonly providerThreadId: OrchestrationV2ProviderThread["id"];
      readonly runOrdinal: number;
      readonly worktreePath: string | null;
      readonly inheritedBackgroundTurnItems: ReturnType<
        typeof RunExecutionService.selectInheritedBackgroundTurnItems
      >;
    }) => {
      const isCurrentAttemptIn = (statuses: ReadonlyArray<OrchestrationV2Run["status"]>) =>
        projectionStore
          .getRun(input.threadId, input.runId)
          .pipe(
            Effect.map(
              (run) => run?.activeAttemptId === input.attemptId && statuses.includes(run.status),
            ),
          );
      const isCurrentAttemptInStatus = (expectedStatus: OrchestrationV2Run["status"]) =>
        isCurrentAttemptIn([expectedStatus]);
      const interruptRequests = () =>
        projectionStore.getThreadRecords(input.threadId, ["turnItems"], {
          turnItemTypes: ["run_interrupt_request"],
          turnItemRunIds: [input.runId],
        });
      const readStop = Effect.fnUntraced(
        function* (providerTurnId: ProviderTurnId | null) {
          // Read the attempt and Stop together, independently of the acknowledgement's getRun.
          const { runs, turnItems } = yield* projectionStore.getThreadRecords(
            input.threadId,
            ["runs", "turnItems"],
            {
              runIds: [input.runId],
              turnItemTypes: ["run_interrupt_request"],
              turnItemRunIds: [input.runId],
            },
          );
          const run = runs.find((candidate) => candidate.id === input.runId);
          if (run?.activeAttemptId !== input.attemptId) return false;
          if (run.status !== "running" && run.status !== "interrupted") return false;
          const request = turnItems.find((item) => item.type === "run_interrupt_request");
          if (
            request === undefined ||
            request.status === "cancelled" ||
            request.nodeId !== run.rootNodeId ||
            request.providerThreadId !== input.providerThreadId
          )
            return false;
          return request.providerTurnId === null
            ? run.status === "interrupted"
            : request.providerTurnId === providerTurnId;
        },
        Effect.orElseSucceed(() => false),
      );
      return {
        isCurrentAttemptInStatus,
        wasStopped: readStop(null),
        promptStopped: (providerTurnId: ProviderTurnId) =>
          interruptRequests().pipe(
            Effect.map(({ turnItems }) =>
              turnItems.some(
                (item) =>
                  item.type === "run_interrupt_request" &&
                  item.status !== "cancelled" &&
                  item.providerThreadId === input.providerThreadId &&
                  item.providerTurnId === providerTurnId,
              ),
            ),
          ),
        queuedStartStop: (providerTurnId: ProviderTurnId) => {
          const wasStopped = readStop(providerTurnId);
          return {
            wasStopped,
            awaitStop: Effect.gen(function* () {
              const afterSequence = yield* eventSink.latestSequence({ threadId: input.threadId });
              if (yield* wasStopped) return true;
              // A turn-bound Stop records intent without changing the run status.
              const stop = yield* eventSink
                .stream({ threadId: input.threadId, eventType: "turn-item.updated", afterSequence })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "turn-item.updated" &&
                      event.payload.type === "run_interrupt_request" &&
                      event.payload.runId === input.runId &&
                      event.payload.providerThreadId === input.providerThreadId &&
                      (event.payload.providerTurnId === null ||
                        event.payload.providerTurnId === providerTurnId),
                  ),
                  Stream.filterEffect(() => wasStopped),
                  Stream.runHead,
                );
              return Option.isSome(stop);
            }).pipe(Effect.orElseSucceed(() => false)),
          };
        },
        loadInheritedBackgroundTurnItems: () =>
          projectionStore
            .getInheritedBackgroundTurnItems({
              threadId: input.threadId,
              currentProviderThreadId: input.providerThreadId,
              currentRunOrdinal: input.runOrdinal,
            })
            .pipe(Effect.catchCause(() => Effect.succeed(input.inheritedBackgroundTurnItems))),
        loadPendingBackgroundTasks: (
          fallback: OrchestrationV2ProviderThread["pendingBackgroundTasks"],
        ) =>
          projectionStore
            // Without the filter this also reads the provider thread of every subagent the thread ever had.
            .getThreadRecords(input.threadId, ["providerThreads"], {
              providerThreadIds: [input.providerThreadId],
            })
            .pipe(
              Effect.map(
                ({ providerThreads }) =>
                  providerThreads.find((stored) => stored.id === input.providerThreadId)
                    ?.pendingBackgroundTasks,
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to read stored background tasks before a turn start.", {
                  threadId: input.threadId,
                  cause,
                }).pipe(Effect.as(fallback)),
              ),
            ),
        readLatestProviderTurnOrdinal: (turn: {
          readonly threadId: ThreadId;
          readonly providerThreadId: OrchestrationV2ProviderThread["id"];
        }) =>
          projectionStore
            .getThreadRecords(turn.threadId, ["providerTurns"], {
              providerTurnThreadIds: [turn.providerThreadId],
              latestProviderTurnOnly: true,
            })
            .pipe(
              Effect.map((records) => records.providerTurns[0]?.ordinal ?? 0),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to read stored provider turn ordinals.", {
                  threadId: turn.threadId,
                  cause,
                }).pipe(Effect.as(0)),
              ),
            ),
        shouldStartProviderTurn: () => isCurrentAttemptInStatus("running"),
        shouldFinalizeRun: () => isCurrentAttemptIn(["starting", "running"]),
        hasUnpairedRunInterruptRequest: () =>
          projectionStore
            .hasUnpairedRunInterruptRequest(
              input.threadId,
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-request",
              }),
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-result",
              }),
            )
            .pipe(Effect.catchCause(() => Effect.succeed(false))),
        hasWorkspaceMoved: () =>
          projectionStore.getThread(input.threadId).pipe(
            Effect.map((current) => current.worktreePath !== input.worktreePath),
            Effect.catchCause(() => Effect.succeed(false)),
          ),
        loadWorktreeHandoffTool: Effect.fn("ProviderTurnStartService.loadWorktreeHandoffTool")(
          function* (providerTurnId: ProviderTurnId) {
            const { thread, turnItems } = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["turnItems"],
              {
                turnItemRunId: input.runId,
                turnItemTypes: ["dynamic_tool"],
                turnItemStatuses: ["pending", "running", "waiting", "interrupted", "cancelled"],
              },
            );
            if (thread.worktreePath === null) return;
            const item = turnItems.findLast(
              (candidate) =>
                candidate.type === "dynamic_tool" &&
                candidate.providerThreadId === input.providerThreadId &&
                (candidate.providerTurnId === null ||
                  candidate.providerTurnId === providerTurnId) &&
                candidate.toolNonExecutionKind !== "declined" &&
                resolveT3McpToolId(candidate.toolName) === "t3_worktree_handoff" &&
                (!Predicate.hasProperty(candidate.input, "branch") ||
                  candidate.input.branch === thread.branch),
            );
            if (item === undefined) return;
            const node =
              item.nodeId === null
                ? undefined
                : (yield* projectionStore.getThreadRecords(input.threadId, ["nodes"], {
                    nodeIds: [item.nodeId],
                  })).nodes.find((candidate) => candidate.kind === "tool_call");
            return { item, node };
          },
          Effect.catch((cause) =>
            Effect.logWarning("Failed to load the worktree handoff tool.", {
              runId: input.runId,
              cause,
            }).pipe(Effect.as(undefined)),
          ),
        ),
        loadUnsettledWork: (threadId: ThreadId, nodeIds: ReadonlyArray<NodeId>) =>
          projectionStore
            .getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
              nodeIds,
              subagentIds: nodeIds,
              turnItemStatuses: ["pending", "running", "waiting"],
            })
            .pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () =>
                  Effect.succeed({ subagents: [], nodes: [], turnItems: [] }),
              }),
            ),
        loadOpenStreamedSteps: Effect.fn("ProviderTurnStartService.loadOpenStreamedSteps")(
          function* (providerTurnId: ProviderTurnId) {
            const stored = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["messages", "nodes", "turnItems"],
              {
                messageRunIds: [input.runId],
                messageRoles: ["assistant"],
                nodeRunId: input.runId,
                turnItemRunIds: [input.runId],
                turnItemTypes: ["assistant_message", "reasoning", "compaction"],
                turnItemStatuses: ["pending", "running", "waiting"],
              },
            );
            const turnItems = stored.turnItems.filter(
              (item) => item.providerTurnId === providerTurnId,
            );
            const messageIds = new Set(
              turnItems.flatMap((item) =>
                item.type === "assistant_message" ? [item.messageId] : [],
              ),
            );
            // Compactions have no node kind of their own: some share the root node, others get a
            // tool or system node with the same native item.
            const compactions = new Map(
              turnItems.flatMap((item) =>
                item.type === "compaction" && item.nodeId !== null && item.nativeItemRef !== null
                  ? [[item.nodeId, item.nativeItemRef.nativeId] as const]
                  : [],
              ),
            );
            return {
              turnItems,
              messages: stored.messages.filter(
                (message) => message.streaming && messageIds.has(message.id),
              ),
              nodes: stored.nodes.filter(
                (node) =>
                  node.providerTurnId === providerTurnId &&
                  (node.kind === "assistant_message" ||
                    node.kind === "reasoning" ||
                    (node.nativeItemRef !== null &&
                      compactions.get(node.id) === node.nativeItemRef.nativeId)),
              ),
            };
          },
        ),
        loadRunInterruptReason: () =>
          projectionStore
            .getThreadRecords(input.threadId, ["turnItems", "providerTurns", "runtimeRequests"], {
              turnItemTypes: ["run_interrupt_request"],
              turnItemStatuses: ["completed"],
              turnItemRunIds: [input.runId],
              providerTurnAttemptId: input.attemptId,
              runtimeRequestStatuses: ["resolved"],
            })
            .pipe(
              Effect.flatMap(({ turnItems, providerTurns, runtimeRequests }) => {
                const request = turnItems.find((item) => item.type === "run_interrupt_request");
                if (request?.type === "run_interrupt_request") {
                  return Effect.succeed(request.message);
                }
                const cancelled = runtimeRequests.findLast(
                  ({ providerTurnId, decision, kind }) =>
                    decision === "cancel" &&
                    kind !== "mcp-elicitation" &&
                    kind !== "user_input" &&
                    providerTurns.some((turn) => turn.id === providerTurnId),
                );
                const cancelledAt = cancelled?.resolvedAt;
                if (cancelled === undefined || !cancelledAt) return Effect.undefined;
                // Cancel ends most approvals' turn, but Codex goes on after a permission request.
                // A step started since then means something else ended the turn.
                return projectionStore
                  .getThreadRecords(input.threadId, ["turnItems"], {
                    turnItemRunIds: [input.runId],
                  })
                  .pipe(
                    Effect.map(({ turnItems: steps }) =>
                      steps.some(
                        ({ providerTurnId, type, startedAt }) =>
                          providerTurnId === cancelled.providerTurnId &&
                          type !== "system_notice" &&
                          startedAt !== null &&
                          DateTime.isGreaterThan(startedAt, cancelledAt),
                      )
                        ? undefined
                        : RUN_STOPPED_BY_USER_REASON,
                    ),
                  );
              }),
              // A missed Stop request leaves a `closeSessionOnStop` session open.
              Effect.retry({ times: 2 }),
              Effect.catchCause(() => Effect.undefined),
            ),
        // Some adapters store a refusal without its decision, so anything short of a clear yes counts.
        hasUnacceptedRequest: (providerTurnId: ProviderTurnId) =>
          projectionStore.getThreadRecords(input.threadId, ["runtimeRequests"]).pipe(
            Effect.map(({ runtimeRequests }) =>
              runtimeRequests.some(
                (request) =>
                  request.providerTurnId === providerTurnId &&
                  request.answers === undefined &&
                  (request.decision === undefined ||
                    request.decision === "decline" ||
                    request.decision === "cancel"),
              ),
            ),
            Effect.catchCause(() => Effect.succeed(true)),
          ),
      };
    };

    const makeDeliverySession = (
      session: ProviderAdapter.ProviderAdapterSessionRuntime,
      startWithHandoffs: (
        input: Parameters<ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"]>[0],
        compact?: boolean,
      ) => ReturnType<ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"]>,
    ) => {
      let deliver: typeof startWithHandoffs | undefined = startWithHandoffs;
      const start = (
        input: Parameters<ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"]>[0],
        compact = false,
      ) =>
        Effect.suspend(() => {
          if (deliver !== undefined) return deliver(input, compact);
          return compact && session.compactThread !== undefined
            ? session.compactThread(input)
            : session.startTurn(input);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              deliver = undefined;
            }),
          ),
        );
      return {
        ...session,
        get providerSession() {
          return session.providerSession;
        },
        startTurn: (input: Parameters<typeof session.startTurn>[0]) => start(input),
        ...(session.compactThread === undefined
          ? {}
          : {
              compactThread: (input: Parameters<typeof session.startTurn>[0]) => start(input, true),
            }),
      };
    };

    const writeWithStartClaim = Effect.fn("ProviderTurnStartService.writeWithStartClaim")(
      function* (input: Parameters<typeof eventSink.writeIfRunCurrent>[0], checkStop = false) {
        const write = Effect.andThen(
          checkStop
            ? eventSink.assertRuntimeStopStartAllowed({
                threadId: input.threadId,
                runId: input.runId,
              })
            : Effect.void,
          eventSink.writeIfRunCurrent(input),
        );
        const claim = yield* Effect.serviceOption(CurrentEffectClaim);
        if (Option.isNone(claim)) return yield* write;
        return yield* claim.value.use((captured) => {
          const request = captured.request;
          if (
            captured.threadId !== input.threadId ||
            (request.type !== "provider-turn.start" && request.type !== "provider-turn.restart") ||
            request.runId !== input.runId
          )
            return Effect.fail(new EffectClaimLost({ effectId: captured.id }));
          // The second custody read shares the write transaction, so another
          // worker cannot reclaim the effect between this check and commit.
          return eventSink.withProviderBatch(claim.value.check.pipe(Effect.andThen(write)));
        });
      },
    );

    const writeBeforeStart = Effect.fn("orchestrationV2.providerTurnStart.writeBeforeStart")(
      function* (input: {
        readonly run: OrchestrationV2Run;
        readonly rootNode: OrchestrationV2ExecutionNode;
        readonly attempt: OrchestrationV2RunAttempt;
        readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly signal: string;
        readonly status: "completed" | "failed" | "starting";
        readonly now: DateTime.Utc;
        readonly startedAt?: DateTime.Utc;
        readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
        readonly itemProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
        readonly item:
          | Pick<Extract<OrchestrationV2TurnItem, { type: "error" }>, "type" | "title" | "failure">
          | Pick<
              Extract<OrchestrationV2TurnItem, { type: "compaction" }>,
              "type" | "title" | "driver" | "summary" | "beforeTokenCount" | "afterTokenCount"
            >
          | Pick<
              Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
              "type" | "title" | "input" | "output" | "exitCode"
            >;
        readonly startRefusalReason?:
          | "restart_admission"
          | "continuity_unavailable"
          | "continuity_held"
          | "control_held";
        readonly providerThreadUpdate?: OrchestrationV2ProviderThread;
        readonly checkoutRecovery?: {
          readonly node: OrchestrationV2ExecutionNode;
          readonly item: OrchestrationV2TurnItem;
          readonly request: OrchestrationV2RuntimeRequest;
        };
        readonly requireStartClaim?: true;
        readonly startFailureCause?: unknown;
        /** Checked right before the write; false leaves the run as it is. */
        readonly beforeWrite?: Effect.Effect<boolean>;
        readonly additionalEvents?: ReadonlyArray<OrchestrationV2DomainEvent>;
      }) {
        const { run, rootNode, attempt, turnItems, now, status } = input;
        const runId = run.id;
        const started = input.startedAt === undefined ? {} : { startedAt: input.startedAt };
        const item: OrchestrationV2TurnItem = {
          id: idAllocator.derive.runSignalTurnItem({ runId, signal: input.signal }),
          threadId: run.threadId,
          runId,
          nodeId: rootNode.id,
          providerThreadId: input.itemProviderThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal:
            Math.max(
              0,
              ...turnItems.filter((item) => item.runId === runId).map((item) => item.ordinal),
            ) + 1,
          status: status === "starting" ? "completed" : status,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          ...input.item,
        };
        const eventPayloads = [
          { type: "turn-item.updated", payload: item },
          ...(status === "starting"
            ? []
            : ([
                { type: "run.updated", payload: { ...run, status, ...started, completedAt: now } },
                {
                  type: "run-attempt.updated",
                  payload: {
                    ...attempt,
                    status,
                    ...started,
                    completedAt: now,
                    ...(input.startRefusalReason === undefined ||
                    attempt.providerSettlement !== undefined
                      ? {}
                      : { providerSettlement: null }),
                  },
                },
                {
                  type: "node.updated",
                  payload: { ...rootNode, status, ...started, completedAt: now },
                },
              ] as const)),
          ...(input.providerThreadUpdate === undefined
            ? []
            : [
                {
                  type: "provider-thread.updated" as const,
                  payload: input.providerThreadUpdate,
                },
              ]),
          ...(input.checkoutRecovery === undefined
            ? []
            : [
                { type: "node.updated" as const, payload: input.checkoutRecovery.node },
                { type: "turn-item.updated" as const, payload: input.checkoutRecovery.item },
                {
                  type: "runtime-request.updated" as const,
                  payload: input.checkoutRecovery.request,
                },
              ]),
        ] as const;
        const events = yield* Effect.forEach(eventPayloads, (event) =>
          Effect.gen(function* () {
            return {
              ...event,
              id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
              threadId: run.threadId,
              runId,
              nodeId:
                input.checkoutRecovery !== undefined &&
                ((event.type === "node.updated" &&
                  event.payload.id === input.checkoutRecovery.node.id) ||
                  (event.type === "turn-item.updated" &&
                    event.payload.id === input.checkoutRecovery.item.id) ||
                  event.type === "runtime-request.updated")
                  ? input.checkoutRecovery.node.id
                  : rootNode.id,
              providerInstanceId: input.providerInstanceId,
              occurredAt: now,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        if (input.beforeWrite !== undefined && !(yield* input.beforeWrite))
          return "unused" as const;
        const written = yield* (
          input.requireStartClaim === true || input.startRefusalReason !== undefined
            ? writeWithStartClaim
            : eventSink.writeIfRunCurrent
        )({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: [...events, ...(input.additionalEvents ?? [])],
          ...(status === "failed" && !terminalStartFailure(input.startFailureCause)
            ? { deferRecoveryFailureForAncestorStop: true as const }
            : {}),
          ...(input.startRefusalReason === undefined
            ? {}
            : {
                startRefusalReason: input.startRefusalReason,
                effects: [],
              }),
        });
        // A steering restart that cannot start still ends a run whose earlier turns counted.
        if (!written.committed) return "stopped" as const;
        if (status === "starting") return "switched" as const;
        yield* launches.finish(attempt.id, false);
        yield* turnAnalytics.runSettled({
          runId,
          status,
          completedAt: now,
          childrenRunning: false,
        });
        return "settled" as const;
      },
    );

    /**
     * Moves the provider thread onto a compaction prepared while it worked. A compaction run then
     * ends without a provider turn; any other run starts again on the compacted session.
     */
    const applyPreparedCompaction = Effect.fn(
      "orchestrationV2.providerTurnStart.applyPreparedCompaction",
    )(function* (input: {
      readonly compaction: PreparedBackgroundCompaction;
      readonly applyPreparedCompaction: NonNullable<
        ProviderAdapter.ProviderAdapterSessionRuntime["applyPreparedCompaction"]
      >;
      readonly discard: ProviderAdapter.ProviderAdapterSessionRuntime["discardPreparedCompaction"];
      readonly sessionThreshold: number | undefined;
      readonly blocked: Effect.Effect<boolean>;
      readonly message: "compaction" | "other_slash" | "normal";
      readonly run: OrchestrationV2Run;
      readonly rootNode: OrchestrationV2ExecutionNode;
      readonly attempt: OrchestrationV2RunAttempt;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly projection: Pick<
        OrchestrationV2ThreadProjection,
        "runs" | "attempts" | "providerTurns" | "turnItems" | "contextHandoffs"
      >;
      readonly driver: OrchestrationV2ProviderThread["driver"];
    }) {
      const { compaction, run, rootNode, attempt, providerThread } = input;
      const logContext = {
        threadId: run.threadId,
        runId: run.id,
        providerThreadId: providerThread.id,
      };
      const enabled = serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.backgroundCompactionEnabled),
        Effect.orElseSucceed(() => false),
      );
      // A delivery still pending on the source is settled by a turn on the source; moving now
      // would leave it there and send its history again. Kept for a later turn.
      const sourceNativeId = providerThread.nativeThreadRef?.nativeId;
      if (
        input.projection.contextHandoffs.some(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.status === "pending" &&
            handoff.delivery.nativeThreadId === sourceNativeId,
        )
      ) {
        return "unused" as const;
      }
      const matches =
        backgroundCompactionMatches(compaction, { providerThread, run }) && (yield* enabled);
      // The turn-start projection holds only this run's items; earlier compactions bound growth.
      const compactions = matches
        ? yield* projectionStore
            .getThreadRecords(run.threadId, ["turnItems"], {
              turnItemTypes: ["compaction"],
              turnItemStatuses: ["completed"],
            })
            .pipe(
              Effect.map((records) => records.turnItems),
              Effect.orElseSucceed(() => input.projection.turnItems),
            )
        : [];
      const usageByRun = matches
        ? providerThreadUsageByRun(
            { ...input.projection, turnItems: compactions },
            providerThread.id,
            run.ordinal,
          )
        : [];
      const reason = matches
        ? backgroundCompactionApplyReason({
            compaction,
            message: input.message,
            usageByRun,
            sessionThreshold: input.sessionThreshold,
          })
        : null;
      // Kept for a later turn only while it still fits the session and nothing asked to compact.
      if (reason === null && matches && input.message !== "compaction") return "unused" as const;
      // Taking the copy now would drop it, and the next turn would pay for another.
      if (reason === "compaction_due" && (yield* input.blocked)) return "unused" as const;
      // Keep the copy visible to invalidation until the write. The taker owns all cleanup.
      let committed = false;
      const applyTaken = Effect.gen(function* () {
        if (reason === null || reason === "does_not_fit") return "unused" as const;
        const applied = yield* input
          .applyPreparedCompaction({
            providerThread,
            prepared: compaction.prepared,
            modelSelection: compaction.modelSelection,
          })
          .pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("background compaction could not be applied", {
                  ...logContext,
                  cause,
                }).pipe(Effect.as(null)),
            ),
          );
        if (applied?.nativeThreadRef?.nativeId == null) return "unused" as const;
        const now = yield* DateTime.now;
        // Usage measured before the switch counts what the compaction removed.
        const switched: OrchestrationV2ProviderThread = {
          ...applied,
          contextUsage: null,
          updatedAt: now,
        };
        const item = {
          type: "compaction" as const,
          title: "Context compacted",
          driver: input.driver,
          ...backgroundCompactionTokenCounts(compaction, usageByRun.at(-1)),
        };
        const signal = "background-compaction";
        // The copy holds everything the source session did, so history delivered to the source
        // stays delivered; otherwise a missed run's retry would be sent into the copy again.
        const copyNativeThreadId = applied.nativeThreadRef.nativeId;
        const carriedHandoffs = yield* Effect.forEach(
          input.projection.contextHandoffs.filter(
            (handoff) =>
              handoff.toProviderThreadId === providerThread.id &&
              handoff.delivery !== undefined &&
              handoff.delivery.status !== "pending" &&
              handoff.delivery.nativeThreadId === sourceNativeId,
          ),
          (handoff) =>
            Effect.gen(function* () {
              return {
                id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
                type: "context-handoff.updated" as const,
                threadId: run.threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...handoff,
                  delivery: { ...handoff.delivery!, nativeThreadId: copyNativeThreadId },
                  updatedAt: now,
                },
              } satisfies OrchestrationV2DomainEvent;
            }),
        );
        const command = reason === "compaction_command";
        return yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: input.projection.turnItems,
          signal,
          status: command ? "completed" : "starting",
          now,
          startedAt: now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item,
          providerThreadUpdate: command ? { ...switched, status: "idle" } : switched,
          beforeWrite: enabled.pipe(
            Effect.flatMap((on) =>
              on ? backgroundCompactions.release(compaction) : Effect.succeed(false),
            ),
          ),
          additionalEvents: carriedHandoffs,
        }).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() => {
              committed = outcome === "switched" || outcome === "settled";
            }),
          ),
          Effect.uninterruptible,
          Effect.tap((outcome) =>
            Effect.logInfo("background compaction apply", { ...logContext, reason, outcome }),
          ),
        );
      });
      return yield* Effect.acquireUseRelease(
        backgroundCompactions.take(compaction),
        (taken) => (taken ? applyTaken : Effect.succeed("unused" as const)),
        (taken) =>
          !taken || committed
            ? Effect.void
            : backgroundCompactions
                .release(compaction)
                .pipe(Effect.andThen(input.discard?.(compaction.prepared) ?? Effect.void)),
      );
    });

    const start = Effect.fn("orchestrationV2.providerTurnStart.start")(function* (
      input: RunStartInput,
      captureStartingRun: (run: OrchestrationV2Run) => void,
      admissionValid: Effect.Effect<boolean> | undefined,
      sharedPaths: ReadonlySet<string> | undefined,
      onRebound: (replacement: CodexAuto.Replacement) => void,
      nativeFork: Effect.Success<ReturnType<typeof makeNativeFork>>,
      unsent: ParkedStart.UnsentProof,
    ) {
      const { runId, threadId } = input;
      // Reassigned only after checkout recreation rebinds this thread's workspace.
      let projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
      const run = projection.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) {
        return yield* new ProviderTurnStartError({ runId, cause: `Run ${runId} was not found.` });
      }
      if (
        projection.thread.deletedAt != null ||
        run.status !== "starting" ||
        (input.expectedAttemptId !== undefined && run.activeAttemptId !== input.expectedAttemptId)
      ) {
        return;
      }
      const resolvePolicy = Effect.suspend(() =>
        runtimePolicy.resolve({ thread: projection.thread, modelSelection: run.modelSelection }),
      ).pipe(Effect.result);
      // A project can gain folders while queued. Check the actual grants before any startup
      // writes and use that same policy so a removed folder stays revoked.
      const sharedPolicy = sharedPaths ? yield* resolvePolicy : undefined;
      if (sharedPaths && sharedPolicy?._tag === "Success") {
        const { cwd, workspace } = sharedPolicy.success;
        const policyPaths = workspace?.folders.map((folder) => folder.path) ?? [];
        if (cwd !== null) policyPaths.push(cwd);
        if (policyPaths.some((folder) => !sharedPaths.has(folder))) {
          return { retryCheckout: { thread: projection.thread, policyPaths } };
        }
      }
      captureStartingRun(run);
      const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      const selectedProviderThread = projection.providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      const checkpointScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === rootNode?.checkpointScopeId,
      );
      // Older versions also stored subagent replies as history handoffs. Their
      // queued completion messages carry the results without a history budget.
      const subagentResultTransfers = new Set(
        projection.contextTransfers
          .filter((transfer) => transfer.type === "subagent_result")
          .map((transfer) => transfer.id),
      );
      const forkTransferIds = new Set(
        projection.contextTransfers
          .filter(
            (transfer) => transfer.type === "fork" && transfer.targetThreadId === input.threadId,
          )
          .map((transfer) => transfer.id),
      );
      const contextBoundary = contextBoundaryOrdinal(projection);
      // Rewinding a fork to its start can swap in an empty native session, losing the turn that
      // carried the source thread's history. Delivery skips a session that already holds it, and
      // a later fresh-context run starts without it.
      const isForkHistoryOfRewoundRun = (handoff: OrchestrationV2ContextHandoff) =>
        run.freshContext !== true &&
        handoff.transferId != null &&
        forkTransferIds.has(handoff.transferId) &&
        projection.runs.some(
          (source) =>
            source.id === handoff.targetRunId &&
            source.status === "rolled_back" &&
            source.ordinal >= contextBoundary,
        );
      const deliveredAttemptIds = new Set<RunAttemptId | null>();
      const deferredAttemptIds = new Set<RunAttemptId | null>();
      for (const turn of projection.providerTurns) {
        if (isDeliveredProviderTurn(turn)) deliveredAttemptIds.add(turn.runAttemptId);
        if (turn.contextDeferred === true) deferredAttemptIds.add(turn.runAttemptId);
      }
      const commandMessageIds = new Set(
        projection.messages.filter(isSlashCommandMessage).map((candidate) => candidate.id),
      );
      if (deferredAttemptIds.size > 0) {
        for (const source of projection.runs) {
          if (deferredAttemptIds.has(source.activeAttemptId))
            commandMessageIds.add(source.userMessageId);
        }
      }
      let deliveredRuns: ReadonlySet<RunId> | undefined;
      const deliveredRunIds = () =>
        (deliveredRuns ??= new Set(
          projection.attempts
            .filter((attempt) => deliveredAttemptIds.has(attempt.id))
            .map((attempt) => attempt.runId),
        ));
      const keptAcceptedRunsAfter = (ordinal: number) => {
        return projection.runs.filter(
          (source) =>
            source.providerThreadId === run.providerThreadId &&
            source.ordinal > ordinal &&
            source.ordinal < run.ordinal &&
            source.status !== "rolled_back" &&
            (source.status === "completed" || deliveredRunIds().has(source.id)),
        );
      };
      // A retry delta carries later refused prompts. An accepted prompt and its reply need the full recovery history.
      const firstDestination = selectedProviderThread?.firstRunOrdinal;
      const firstHandoff =
        run.freshContext !== true &&
        firstDestination != null &&
        firstDestination > Math.max(1, contextBoundary) &&
        selectedProviderThread !== undefined &&
        projection.contextHandoffs.length > 0
          ? findProviderHandoffAtRewindBoundary(
              selectedProviderThread,
              projection.runs.find((source) => source.ordinal === firstDestination - 1),
              projection.contextHandoffs,
            )
          : undefined;
      const isRewoundBoundaryHandoff =
        firstHandoff !== undefined &&
        (firstHandoff.delivery === undefined || firstHandoff.delivery.status === "pending") &&
        projection.runs.some(
          (source) => source.id === firstHandoff.targetRunId && source.status === "rolled_back",
        );
      const keptAcceptedAfterFirstHandoff = isRewoundBoundaryHandoff
        ? keptAcceptedRunsAfter(firstHandoff.coveredRunOrdinals.to)
        : [];
      const rewoundHandoff =
        isRewoundBoundaryHandoff && keptAcceptedAfterFirstHandoff.length === 0
          ? firstHandoff
          : undefined;
      // Slash commands defer inline delivery, so keep the rewound handoff pending until a prompt consumes it.
      const deferredRewoundHandoff =
        isRewoundBoundaryHandoff &&
        firstHandoff.delivery === undefined &&
        keptAcceptedAfterFirstHandoff.every((source) => commandMessageIds.has(source.userMessageId))
          ? firstHandoff
          : undefined;
      // A server stopped before the prompt went out queues the run again, and the session it had
      // opened resumes without the unsent history. A later rewind can discard turns that history
      // quotes, but a range from another thread (a fork source, a merge-back) numbers other runs.
      const isUnsent = (handoff: OrchestrationV2ContextHandoff) =>
        handoff.delivery === undefined &&
        !(
          handoff.fromProviderThreadIds.some((id) =>
            projection.providerThreads.some((candidate) => candidate.id === id),
          ) &&
          projection.runs.some(
            (source) =>
              source.status === "rolled_back" &&
              source.completedAt !== null &&
              DateTime.isGreaterThan(source.completedAt, handoff.createdAt) &&
              source.ordinal >= handoff.coveredRunOrdinals.from &&
              source.ordinal <= handoff.coveredRunOrdinals.to,
          )
        );
      const isOwnSummary = (handoff: OrchestrationV2ContextHandoff) =>
        handoff.strategy === "full_thread_summary" &&
        handoff.toProviderThreadId === selectedProviderThread?.id &&
        handoff.fromProviderThreadIds.length > 0 &&
        handoff.fromProviderThreadIds.every((id) => id === selectedProviderThread?.id);
      const nativeThreadId = selectedProviderThread?.nativeThreadRef?.nativeId;
      // The session has the turns of an unsent summary when it ran them itself (the server stopped
      // before saving the replacement) or took a later summary. Sending it would repeat them.
      const isHeldByNativeSession = (handoff: OrchestrationV2ContextHandoff) =>
        nativeThreadId != null &&
        handoff.delivery === undefined &&
        isOwnSummary(handoff) &&
        (projection.attempts.some(
          (source) =>
            source.providerThreadId === selectedProviderThread?.id &&
            source.nativeThreadId === nativeThreadId &&
            source.startedAt !== null &&
            DateTime.isLessThan(source.startedAt, handoff.createdAt) &&
            deliveredAttemptIds.has(source.id),
        ) ||
          projection.contextHandoffs.some(
            (later) =>
              isOwnSummary(later) &&
              later.delivery?.nativeThreadId === nativeThreadId &&
              later.delivery.status !== "pending" &&
              later.coveredRunOrdinals.to >= handoff.coveredRunOrdinals.to,
          ));
      const isPendingForRun = (handoff: OrchestrationV2ContextHandoff, anyProviderThread = false) =>
        handoff.status === "ready" &&
        (handoff.targetRunId === run.id ||
          handoff === rewoundHandoff ||
          handoff === deferredRewoundHandoff ||
          isForkHistoryOfRewoundRun(handoff) ||
          ((anyProviderThread || handoff.toProviderThreadId === run.providerThreadId) &&
            projection.runs.some(
              (source) =>
                source.id === handoff.targetRunId &&
                // A settled delivery retires history of this thread: the session that took it
                // holds it, and a fresh session starts from a full summary of the thread. That
                // summary lacks another thread's history (a fork source, a merge-back).
                (((source.status === "failed" ||
                  source.status === "interrupted" ||
                  source.status === "cancelled") &&
                  !(
                    (handoff.delivery?.status === "injected" ||
                      handoff.delivery?.status === "inline") &&
                    handoff.fromProviderThreadIds.length > 0 &&
                    handoff.fromProviderThreadIds.every((id) =>
                      projection.providerThreads.some((candidate) => candidate.id === id),
                    )
                  )) ||
                  (source.status === "completed" &&
                    handoff.delivery === undefined &&
                    // Slash command turns defer history to the next turn.
                    commandMessageIds.has(source.userMessageId)) ||
                  (source.status === "queued" && isUnsent(handoff))),
            )));
      const isSideChatHandoff = (handoff: OrchestrationV2ContextHandoff) =>
        projection.thread.lineage.sideChat === true &&
        ContextHandoffService.isSideChatContextHandoff(handoff);
      let handoffs = projection.contextHandoffs.filter(
        (handoff) =>
          !isSideChatHandoff(handoff) &&
          !isHeldByNativeSession(handoff) &&
          (handoff.transferId == null || !subagentResultTransfers.has(handoff.transferId)) &&
          isPendingForRun(handoff),
      );
      // Carried forward until a provider turn accepts them, and re-sent when a fresh native
      // session rebuilds full history (provider switch, resume recovery, or rewind). A fresh
      // session starts without them, and an unscheduled fresh run retires them. A schedule's fresh
      // run is a side conversation, so the thread's next turn still gets them.
      const activeSideChatHandoffs = projection.contextHandoffs.filter(
        (handoff) => isSideChatHandoff(handoff) && handoff.status === "ready",
      );
      const carriedSideChatHandoffs = activeSideChatHandoffs.filter(
        (handoff) => handoff.delivery === undefined && isPendingForRun(handoff, true),
      );
      const sideChatHandoff = run.freshContext === true ? undefined : carriedSideChatHandoffs[0];
      const nativeForkTransfer = projection.contextTransfers.find(
        (transfer) =>
          transfer.type === "fork" &&
          transfer.targetThreadId === input.threadId &&
          transfer.targetRunId === run.id &&
          transfer.status === "pending" &&
          transfer.resolution === null,
      );
      if (
        rootNode === undefined ||
        attempt === undefined ||
        selectedProviderThread === undefined ||
        selectedProviderThread.providerSessionId === null ||
        message === undefined ||
        checkpointScope === undefined
      ) {
        return yield* new ProviderTurnStartError({
          runId,
          cause: `Run ${runId} is missing its execution projection state.`,
        });
      }
      let providerThread = selectedProviderThread;
      const admissionError = (cause: unknown) =>
        new ProviderAdapter.ProviderAdapterTurnStartError({
          driver: providerThread.driver,
          threadId: input.threadId,
          providerThreadId: providerThread.id,
          runId,
          cause,
        });
      type AdmissionRefusal =
        | "restart_admission"
        | "continuity_unavailable"
        | "continuity_held"
        | "control_held";
      // Jones: while no try of this start has opened a session, a refusal that can clear puts the
      // run back in the queue to start by itself.
      const parkStart = Effect.fn("ProviderTurnStartService.parkStart")(function* (
        blocker: StartBlocker | undefined,
      ) {
        if (
          blocker === undefined ||
          !unsent.proven ||
          input.nativeCreationGuard !== undefined ||
          input.autoReplacement !== undefined ||
          !ParkedStart.mayPark({ thread: projection.thread, message, run, attempt })
        )
          return false;
        const parked = yield* ParkedStart.park({
          write: writeWithStartClaim,
          idAllocator,
          run,
          attemptId: attempt.id,
          turnItems: projection.turnItems,
          blocker,
        });
        if (parked) yield* launches.finish(attempt.id, false);
        return parked;
      });
      let continuityHold: string | undefined;
      // Jones: an evidenced refusal keeps the receiving signal, persisted copy and
      // failure class; a missing admission owner keeps the fail-closed notice.
      const refusalNotice = (
        reason: AdmissionRefusal,
        cause: unknown,
      ): {
        readonly reason: AdmissionRefusal;
        readonly signal: string;
        readonly title: string;
        readonly failure: ReturnType<typeof makeProviderFailure>;
      } => {
        if (typeof cause === "string")
          return {
            reason,
            signal: "start-admission-refused",
            title: "Provider start admission refused",
            failure: makeProviderFailure({ cause, message: "Provider start admission is held." }),
          };
        if (reason === "restart_admission") {
          const held = isRestartThreadHeld(cause) ? cause : undefined;
          return {
            reason,
            signal:
              held === undefined
                ? "provider-restart-admission-failure"
                : `provider-restart-${held.stage}-held`,
            title: "Provider restart is held",
            failure: {
              class: "provider_error",
              message: held?.message ?? "Provider restart preparation could not be verified.",
              code: null,
              retryable: false,
            },
          };
        }
        if (reason === "control_held")
          return {
            reason,
            signal: "provider-control-held",
            title: "Provider work is held",
            failure: {
              class: "provider_error",
              message:
                "Earlier provider control has an unresolved outcome for this conversation. This turn was not started. Stop the exact runtime or wait for its control result before trying again.",
              code: null,
              retryable: false,
            },
          };
        const code =
          reason === "continuity_unavailable" ? appFailureCodeFromCause(cause) : undefined;
        return code !== undefined
          ? {
              reason,
              signal: "goal-continuity-unavailable",
              title: "Continuity check unavailable",
              failure: makeProviderFailure({
                class: "unknown",
                code,
                retryable: true,
                message: "The continuity check could not be read. No provider work was started.",
              }),
            }
          : {
              reason: "continuity_held",
              signal: "goal-continuity-held",
              title: "Goal continuity requires attention",
              failure: makeProviderFailure({
                class: "provider_error",
                message: continuityHeldMessage(continuityHold),
              }),
            };
      };
      const refuseAdmission = Effect.fnUntraced(function* (
        reason: AdmissionRefusal,
        cause: unknown,
      ) {
        const notice = refusalNotice(reason, cause);
        // A string means a service is missing, which no wait brings back.
        if (typeof cause !== "string" && (yield* parkStart(ADMISSION_BLOCKERS[notice.reason])))
          return;
        yield* DateTime.now.pipe(
          Effect.flatMap((now) =>
            writeBeforeStart({
              run,
              rootNode,
              attempt,
              turnItems: projection.turnItems,
              signal: notice.signal,
              status: "failed",
              now,
              startRefusalReason: notice.reason,
              providerInstanceId: run.providerInstanceId,
              itemProviderThreadId: providerThread.id,
              item: { type: "error", title: notice.title, failure: notice.failure },
            }),
          ),
        );
      });
      // The outbox owns the run, not the replacement's live admission. On retry or
      // recovery, settle that exact attempt even if its binding has disappeared.
      if (
        input.autoReplacement === undefined &&
        CodexAuto.isReplacement(run, attempt, providerThread)
      ) {
        yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          requireStartClaim: true,
          signal: "codex-auto-replacement-unavailable",
          status: "failed",
          now: yield* DateTime.now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title: "Codex Auto replacement admission expired",
            failure: makeProviderFailure({
              class: "provider_error",
              retryable: false,
              message:
                "The replacement account lost its original start admission. Check the conversation before retrying.",
            }),
          },
        });
        return;
      }
      if (Option.isNone(restartPreparation) || Option.isNone(startRefusals))
        return yield* refuseAdmission(
          "restart_admission",
          "Original restart admission services are unavailable.",
        );
      const restartAdmission = yield* restartPreparation.value
        .assertThreadOpen(input.threadId)
        .pipe(Effect.result);
      if (restartAdmission._tag === "Failure")
        return yield* refuseAdmission("restart_admission", restartAdmission.failure);
      // Jones: the manager may finish its retained local publication of this exact
      // binding first; admission is then captured against the recovered projection.
      if (providerSessions.reconcileThreadBindingPublication !== undefined) {
        const reconciliation = yield* guardClaim(
          providerSessions.reconcileThreadBindingPublication({
            run,
            providerThread: selectedProviderThread,
            revalidateControl: Effect.fn("ProviderTurnStartService.revalidateRetainedControl")(
              function* (binding) {
                if (Option.isNone(controlService))
                  return yield* admissionError(
                    "Original provider control admission is unavailable.",
                  );
                const hold = yield* ControlAdmission.CurrentStartupPublication;
                yield* controlService.value.assertOpen(
                  {
                    instanceId: binding.providerInstanceId,
                    threadId: binding.threadId,
                    nativeThreadId: binding.nativeThreadId,
                    producer: {
                      instanceId: binding.providerInstanceId,
                      providerSessionId: binding.providerSessionId,
                      runtimeGeneration: binding.runtimeGeneration,
                    },
                  },
                  hold === undefined ? undefined : { hold, binding },
                );
              },
              Effect.mapError(admissionError),
            ),
          }),
        ).pipe(Effect.result);
        if (reconciliation._tag === "Failure") {
          const held = retainedControlHold(reconciliation.failure);
          return yield* held === undefined
            ? new ProviderTurnStartError({ runId, cause: reconciliation.failure })
            : refuseAdmission("control_held", held);
        }
        const recovered = reconciliation.success;
        if (recovered !== null) {
          projection = yield* projectionStore.getTurnStartContext(input.threadId, runId);
          const currentRun = projection.runs.find((candidate) => candidate.id === runId);
          const currentProvider = projection.providerThreads.find(
            (candidate) => candidate.id === selectedProviderThread.id,
          );
          const currentAttempt = projection.attempts.find(
            (candidate) => candidate.id === run.activeAttemptId,
          );
          if (
            currentRun?.status !== "starting" ||
            currentRun.activeAttemptId !== run.activeAttemptId ||
            currentRun.providerThreadId !== selectedProviderThread.id ||
            currentRun.providerInstanceId !== run.providerInstanceId ||
            !modelSelectionsEqual(currentRun.modelSelection, run.modelSelection) ||
            currentAttempt?.status !== "pending" ||
            currentAttempt.runId !== runId ||
            currentAttempt.providerThreadId !== selectedProviderThread.id ||
            currentAttempt.providerInstanceId !== run.providerInstanceId ||
            currentProvider?.providerSessionId !== recovered.providerSessionId ||
            currentProvider.nativeThreadRef?.nativeId !== recovered.nativeThreadRef?.nativeId ||
            currentProvider.runtimeIdentity?.runtimeGeneration !==
              recovered.runtimeIdentity?.runtimeGeneration
          )
            return yield* new ProviderTurnStartError({
              runId,
              cause: "The new run or recovered binding changed during local reconciliation.",
            });
          providerThread = currentProvider;
        }
      }
      if (
        Option.isNone(admissionService) ||
        Option.isNone(continuityService) ||
        Option.isNone(environmentService) ||
        Option.isNone(controlService)
      )
        return yield* refuseAdmission(
          "continuity_unavailable",
          "Original durable start admission services are unavailable.",
        );
      const capture = yield* admissionService.value
        .capture({
          threadId: input.threadId,
          run,
          attemptId: attempt.id,
          providerThread,
        })
        .pipe(Effect.result);
      if (capture._tag === "Failure")
        return yield* isHeldStartAdmission(capture.failure)
          ? refuseAdmission("control_held", capture.failure)
          : Effect.fail(capture.failure);
      let capturedAdmission = capture.success;
      if (
        input.nativeCreationGuard !== undefined &&
        capturedAdmission.nativeCreationGuard !== input.nativeCreationGuard
      )
        return yield* admissionError(
          "Native admission did not retain the original executor-issued guard.",
        );
      const goalContinuity = continuityService.value;
      const controlAdmission = controlService.value;
      const environmentId = yield* environmentService.value.getEnvironmentId;
      let admissionRefusal: AdmissionRefusal | undefined;
      const revalidateCapturedAdmission = () =>
        capturedAdmission.revalidate.pipe(
          Effect.tapError((error) => {
            if (isHeldStartAdmission(error)) admissionRefusal = "control_held";
            return Effect.void;
          }),
        );
      // Jones: once this attempt observed a required continuity owner, its
      // native conversation is never replaced by a fresh one.
      let continuityRequired = false;
      // A delegated task continuation must resume its recorded native session. The
      // requirement is captured once from the continuation owner and travels with
      // this attempt; it is never re-derived from ambient context.
      const continuation = yield* Effect.result(
        requirementFor(Option.getOrUndefined(continuationStore), projection, run, attempt),
      );
      if (
        continuation._tag === "Failure" ||
        (continuation.success !== undefined && nativeForkTransfer !== undefined)
      ) {
        yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "task-continuation-native-identity",
          status: "failed",
          now: yield* DateTime.now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title:
              "Delegated task continuation could not resume its original provider conversation",
            failure: makeProviderFailure({
              class: "provider_error",
              message: "The required task continuation binding is unavailable or changed.",
              ...(continuation._tag === "Failure" ? { cause: continuation.failure } : {}),
            }),
          },
        });
        return;
      }
      const requiredNativeSession = continuation.success;
      const guarded = requiredNativeSession !== undefined;
      const admittedSuccessors = new Map<string, ProviderRuntimeBinding>();
      const equivalentAdmissionBinding = Schema.toEquivalence(ProviderRuntimeBinding);
      const assertAdmission = Effect.fn("ProviderTurnStartService.assertAdmission")(
        (expected: OrchestrationV2ProviderThread) =>
          Effect.gen(function* () {
            yield* revalidateCapturedAdmission();
            if (input.nativeCreationGuard !== undefined)
              yield* NativeProvider.assertNativeProviderStartOperation(
                input.nativeCreationGuard,
                input.threadId,
                runId,
              );
            yield* restartPreparation.value.assertThreadOpen(input.threadId);
            yield* eventSink.assertRuntimeStopStartAllowed({ threadId: input.threadId, runId });
            const fresh = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["runs", "providerThreads"],
              { runIds: [runId], providerThreadIds: [expected.id] },
            );
            if (
              input.autoReplacement &&
              !(yield* codexAuto.stillCurrent(input.autoReplacement, fresh.thread, run))
            )
              return yield* admissionError("Codex Auto replacement admission changed.");
            const currentRun = fresh.runs.find((candidate) => candidate.id === runId);
            const current = fresh.providerThreads.find((candidate) => candidate.id === expected.id);
            const publication = yield* StartAdmission.CurrentBindingPublication;
            const currentGeneration = current?.runtimeIdentity?.runtimeGeneration;
            const currentBinding =
              current === undefined || currentGeneration === undefined
                ? undefined
                : ProviderAdapter.runtimeBinding(current, currentGeneration);
            const retainedSuccessor = admittedSuccessors.get(expected.id);
            const replacement = yield* StartAdmission.CurrentHandoffReplacement;
            const isHandoffReplacement =
              replacement !== undefined &&
              replacement.runId === runId &&
              replacement.attemptId === attempt.id &&
              replacement.providerThreadId === expected.id &&
              replacement.expectedStatus === currentRun?.status &&
              replacement.previousNativeId ===
                (retainedSuccessor?.nativeThreadId ?? expected.nativeThreadRef?.nativeId);
            const previousGeneration =
              (isHandoffReplacement ? retainedSuccessor?.runtimeGeneration : undefined) ??
              expected.runtimeIdentity?.runtimeGeneration ??
              null;
            const fromPublication =
              currentBinding !== undefined &&
              publication !== undefined &&
              publication.previousGeneration === previousGeneration &&
              equivalentAdmissionBinding(currentBinding, publication.binding) &&
              (expected.nativeThreadRef == null ||
                expected.nativeThreadRef.nativeId === currentBinding.nativeThreadId ||
                isHandoffReplacement);
            const isSuccessor =
              fromPublication ||
              (currentBinding !== undefined &&
                retainedSuccessor !== undefined &&
                equivalentAdmissionBinding(currentBinding, retainedSuccessor));
            if (
              currentRun?.activeAttemptId !== attempt.id ||
              !["starting", "running"].includes(currentRun.status) ||
              currentRun.providerThreadId !== expected.id ||
              !modelSelectionsEqual(currentRun.modelSelection, run.modelSelection) ||
              current?.providerSessionId !== expected.providerSessionId ||
              current?.providerInstanceId !== expected.providerInstanceId ||
              (!isSuccessor &&
                (current?.nativeThreadRef?.nativeId !== expected.nativeThreadRef?.nativeId ||
                  current?.runtimeIdentity?.runtimeGeneration !==
                    expected.runtimeIdentity?.runtimeGeneration)) ||
              fresh.thread.archivedAt !== null ||
              fresh.thread.deletedAt !== null ||
              fresh.thread.settledAt !== null
            )
              return yield* admissionError("The original attempt or native binding changed.");
            const admittedProvider = isSuccessor ? current! : expected;
            // Only the requirement captured for this attempt may be in scope.
            const contextualNative = yield* RequiredNativeSession;
            if (contextualNative !== undefined && contextualNative !== requiredNativeSession)
              return yield* admissionError(
                "Required native session does not match the original admission.",
              );
            if (
              requiredNativeSession !== undefined &&
              (requiredNativeSession.runId !== runId ||
                requiredNativeSession.attemptId !== attempt.id ||
                admittedProvider.nativeThreadRef?.nativeId !==
                  requiredNativeSession.nativeSessionId)
            )
              return yield* admissionError(
                "Required native session does not match the original admission.",
              );
            const requirementResult = yield* goalContinuity
              .requirementFor(environmentId, input.threadId)
              .pipe(Effect.result);
            if (requirementResult._tag === "Failure") {
              admissionRefusal = "continuity_unavailable";
              return yield* requirementResult.failure;
            }
            const requirement = requirementResult.success;
            const owner =
              admittedProvider.nativeThreadRef?.nativeId == null
                ? null
                : {
                    environmentId,
                    threadId: input.threadId,
                    providerInstanceId: admittedProvider.providerInstanceId,
                    providerThreadId: admittedProvider.id,
                    driver: admittedProvider.nativeThreadRef.driver,
                    nativeThreadId: admittedProvider.nativeThreadRef.nativeId,
                  };
            continuityHold =
              continuityAdmissionRefusal(requirement, owner) ??
              (requirement.outcome === "required" &&
              continuityRecoveryCapability(
                admittedProvider.driver,
                admittedProvider.nativeThreadRef?.strength === "strong",
              ).turnStart === "unsupported"
                ? "recovery_unsupported"
                : undefined);
            if (continuityHold !== undefined) {
              admissionRefusal = "continuity_held";
              return yield* admissionError("Goal continuity delivery or native ownership is held.");
            }
            if (requirement.outcome === "required") continuityRequired = true;
            const publishing = yield* ControlAdmission.startupPublicationFor(
              publication?.binding,
              admittedProvider,
            );
            const controlResult = yield* controlAdmission
              .assertOpen(
                {
                  instanceId: admittedProvider.providerInstanceId,
                  threadId: input.threadId,
                  nativeThreadId: admittedProvider.nativeThreadRef?.nativeId ?? null,
                  producer:
                    admittedProvider.providerSessionId === null ||
                    admittedProvider.runtimeIdentity?.runtimeGeneration === undefined
                      ? null
                      : {
                          instanceId: admittedProvider.providerInstanceId,
                          providerSessionId: admittedProvider.providerSessionId,
                          runtimeGeneration: admittedProvider.runtimeIdentity.runtimeGeneration,
                        },
                },
                publishing,
              )
              .pipe(Effect.result);
            if (controlResult._tag === "Failure") {
              admissionRefusal = "control_held";
              return yield* controlResult.failure;
            }
            yield* revalidateCapturedAdmission();
            if (fromPublication && currentBinding !== undefined)
              admittedSuccessors.set(expected.id, currentBinding);
          }).pipe(Effect.mapError(admissionError)),
      );
      const initialAdmission = yield* assertAdmission(providerThread).pipe(Effect.result);
      if (initialAdmission._tag === "Failure") {
        // Jones: a transient reader-admission failure keeps retry ownership and
        // settles only when the worker has no retry left. The refusal is
        // assigned inside the admission closure, so it is widened here.
        const observedRefusal = admissionRefusal as AdmissionRefusal | undefined;
        if (
          observedRefusal === "continuity_unavailable" &&
          input.willRetry === true &&
          appFailureCodeFromCause(initialAdmission.failure) !== undefined
        )
          return yield* initialAdmission.failure;
        if (admissionRefusal !== undefined)
          return yield* refuseAdmission(admissionRefusal, initialAdmission.failure);
        return yield* initialAdmission.failure;
      }
      const retireHandoffs = Effect.fnUntraced(function* (
        retired: ReadonlyArray<OrchestrationV2ContextHandoff>,
      ) {
        const updatedAt = yield* DateTime.now;
        return yield* writeWithStartClaim({
          threadId: run.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: yield* Effect.forEach(retired, (handoff) =>
            Effect.map(idAllocator.allocate.event({ threadId: projection.thread.id }), (id) => ({
              id,
              type: "context-handoff.updated" as const,
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: updatedAt,
              payload: { ...handoff, status: "superseded" as const, updatedAt },
            })),
          ),
        });
      });
      if (
        activeSideChatHandoffs.length > 0 &&
        run.freshContext === true &&
        !isScheduledFreshRun(run, projection.turnItems)
      ) {
        if (!(yield* retireHandoffs(activeSideChatHandoffs)).committed) return;
      }
      const manualResume =
        run.manualContinuationOfRunId !== undefined && attempt.reason !== "steering_restart";
      const resumeDisposition = manualResume ? yield* capturedAdmission.classifyResume : undefined;
      if (resumeDisposition === "held")
        return yield* admissionError("The original native outcome is unknown; Resume is held.");
      const originalRun = manualResume
        ? projection.runs.find((source) => source.id === run.manualContinuationOfRunId)
        : undefined;
      const originalTurn =
        originalRun === undefined
          ? undefined
          : latestProviderTurnForAttempt(projection.providerTurns, originalRun.activeAttemptId);
      // The durable owner first admits this exact native conversation. A terminal
      // that explicitly reports a dropped prompt then permits replay of its input.
      const droppedOriginalPrompt =
        resumeDisposition === "native_resume" &&
        originalRun !== undefined &&
        originalRun.threadId === projection.thread.id &&
        originalRun.providerThreadId === providerThread.id &&
        originalTurn?.promptDropped === true &&
        originalTurn.providerThreadId === providerThread.id &&
        (originalTurn.nativeThreadRef === undefined ||
          (originalTurn.nativeThreadRef.nativeId === providerThread.nativeThreadRef?.nativeId &&
            originalTurn.nativeThreadRef.driver === providerThread.nativeThreadRef?.driver));
      const replayOriginalPrompt = resumeDisposition === "unsent" || droppedOriginalPrompt;
      const resumeSource = replayOriginalPrompt ? originalRun : undefined;
      if (resumeSource?.manualContinuationOfRunId !== undefined)
        return yield* admissionError(
          "A chained Resume requires exact original input certification; replay is held.",
        );
      const unsentResumeMessage =
        resumeSource !== undefined
          ? projection.messages.find((source) => source.id === resumeSource.userMessageId)
          : undefined;
      if (replayOriginalPrompt && unsentResumeMessage === undefined)
        return yield* admissionError("Original unsent input is unavailable; replay is refused.");
      const providerMessage = unsentResumeMessage ?? message;
      const preserveNativeConversation =
        nativeForkTransfer === undefined &&
        nativeConversationMustBePreserved(providerThread, providerMessage);
      const settleStartFailure = Effect.fn("ProviderTurnStartService.settleStartFailure")(
        function* (failed: {
          readonly signal: string;
          readonly title: string;
          readonly error: Error;
          readonly message?: string;
          readonly code?: string;
        }) {
          // Jones: a run-state read that could not complete and a real selection
          // change keep their receiving copy and reader-admission failure code.
          const nestedCause = "cause" in failed.error ? failed.error.cause : undefined;
          const unavailable = isExecutionSessionRevalidationUnavailable(failed.error)
            ? failed.error
            : isExecutionSessionRevalidationUnavailable(nestedCause)
              ? nestedCause
              : undefined;
          const changed =
            isExecutionSessionRevalidationError(failed.error) ||
            isExecutionSessionRevalidationError(nestedCause);
          yield* writeBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            requireStartClaim: true,
            startFailureCause: failed.error,
            signal:
              unavailable !== undefined
                ? "provider-run-state-unavailable"
                : changed
                  ? "provider-selection-changed-before-open"
                  : failed.signal,
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "error",
              title:
                unavailable !== undefined
                  ? "Provider start could not verify its run state"
                  : changed
                    ? "Provider selection changed before opening"
                    : failed.title,
              failure:
                unavailable !== undefined
                  ? makeProviderFailure({
                      class: "unknown",
                      code: appFailureCodeFromCause(unavailable),
                      retryable: true,
                      message: unavailable.message,
                    })
                  : withStartFailureDiagnostic(
                      makeProviderFailure({
                        cause: failed.error,
                        message: failed.message ?? startFailureMessage(failed.error),
                        class: "provider_error",
                        code: failed.code,
                      }),
                      failed.error,
                    ),
            },
          });
          if (terminalStartFailure(failed.error)) return yield* Effect.fail(failed.error);
        },
      );
      yield* capturedAdmission.revalidate;
      yield* startRefusals.value.cross({ threadId: input.threadId, runId, attemptId: attempt.id });
      if (
        expandAssistantCitationsForProvider(providerMessage.text).length >
        PROVIDER_SEND_TURN_MAX_INPUT_CHARS
      ) {
        yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "expanded-input-too-long",
          status: "failed",
          now: yield* DateTime.now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title: "Message is too long",
            failure: makeProviderFailure({
              class: "validation_error",
              message: `Message exceeds ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US")} characters after expanding quotes. Shorten it and try again.`,
            }),
          },
        });
        return;
      }
      if (
        providerMessage.attachments.length === 0 &&
        providerMessage.text.trimStart().startsWith("/")
      ) {
        const isEmptyCompaction =
          providerMessage.text.trim().toLowerCase() === "/compact" && !projection.hasConversation;
        // Preparation may select a new provider; account commands still target the last native session.
        const nativeThreads = new Map(
          projection.providerThreads
            .filter(
              (candidate) => candidate.ownerNodeId === null && candidate.nativeThreadRef !== null,
            )
            .map((candidate) => [candidate.id, candidate]),
        );
        const previousNativeRun = projection.runs.reduce<OrchestrationV2Run | undefined>(
          (previous, candidate) =>
            candidate.ordinal < run.ordinal &&
            candidate.providerThreadId !== null &&
            nativeThreads.has(candidate.providerThreadId) &&
            (previous === undefined || candidate.ordinal > previous.ordinal)
              ? candidate
              : previous,
          undefined,
        );
        const nativeThread = nativeThreads.get(
          previousNativeRun?.providerThreadId ??
            projection.thread.activeProviderThreadId ??
            providerThread.id,
        );
        const authInstanceId = nativeThread?.providerInstanceId ?? run.providerInstanceId;
        const authResult = isEmptyCompaction
          ? null
          : yield* Effect.result(
              providerAuth.tryHandlePromptCommand({
                instanceId: authInstanceId,
                text: projectComposerContextForProvider({
                  text: providerMessage.text,
                  records: providerMessage.context?.records ?? [],
                }),
                hasAttachments: false,
                // A scheduled delivery keeps its task author's createdBy.
                sentByPerson:
                  providerMessage.createdBy === "user" &&
                  providerMessage.scheduledTaskId === undefined,
              }),
            );
        if (isEmptyCompaction || authResult?._tag === "Failure" || authResult?.success) {
          const now = yield* DateTime.now;
          const failure = isEmptyCompaction
            ? makeProviderFailure({
                class: "validation_error",
                message: "Start a conversation before compacting this thread.",
              })
            : authResult?._tag === "Failure"
              ? makeProviderFailure({
                  class: "permission_error",
                  message: authResult.failure.detail,
                })
              : undefined;
          const status = failure === undefined ? "completed" : "failed";
          yield* writeBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: isEmptyCompaction ? "empty-compaction" : "provider-sign-out",
            status,
            now,
            startedAt: now,
            providerInstanceId: authInstanceId,
            itemProviderThreadId: nativeThread?.id ?? providerThread.id,
            item:
              failure !== undefined
                ? {
                    type: "error",
                    title: isEmptyCompaction
                      ? "Cannot compact an empty thread"
                      : "Provider sign-out failed",
                    failure,
                  }
                : {
                    type: "command_execution",
                    title: "Provider signed out",
                    input: providerMessage.text.trim(),
                    output: "Provider signed out",
                    exitCode: 0,
                  },
            providerThreadUpdate: {
              ...providerThread,
              status:
                providerThread.status === "error"
                  ? "error"
                  : providerThread.nativeThreadRef === null
                    ? "not_loaded"
                    : "idle",
              updatedAt: now,
            },
          });
          return;
        }
      }
      // Compacting only rewrites the conversation. A worktree removed after its work landed stays
      // removed; the next message recreates it. Automatic compactions restore it as before, so
      // a finished thread never gets this error without anyone asking to compact.
      if (
        isCompactionCommandMessage(providerMessage) &&
        idleCompactionOf(providerMessage) === undefined &&
        Option.isSome(yield* findRemovedWorktree(projection.thread))
      ) {
        const now = yield* DateTime.now;
        yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "removed-worktree-compaction",
          status: "failed",
          now,
          startedAt: now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          item: {
            type: "error",
            title: "Cannot compact without the thread's worktree",
            failure: makeProviderFailure({
              class: "validation_error",
              message:
                "This thread's worktree was removed. Send a message to recreate it before compacting.",
            }),
          },
          providerThreadUpdate: {
            ...providerThread,
            status:
              providerThread.status === "error"
                ? "error"
                : providerThread.nativeThreadRef === null
                  ? "not_loaded"
                  : "idle",
            updatedAt: now,
          },
        });
        return;
      }
      const preSessionProviderThreadId = providerThread.id;
      const beforeSession = <A, E, R>(
        operation: PreSessionFailure.Operation,
        effect: Effect.Effect<A, E, R>,
      ) =>
        PreSessionFailure.protect(operation, effect, {
          willRetry: input.willRetry === true,
          nativeGuarded: input.nativeCreationGuard !== undefined,
          settle: (notice) =>
            Effect.flatMap(DateTime.now, (now) =>
              writeBeforeStart({
                run,
                rootNode,
                attempt,
                turnItems: projection.turnItems,
                signal: notice.signal,
                status: "failed",
                now,
                providerInstanceId: run.providerInstanceId,
                itemProviderThreadId: preSessionProviderThreadId,
                item: { type: "error", title: notice.title, failure: notice.failure },
              }).pipe(Effect.asVoid),
            ),
        });
      const preparedCheckoutRequired = capturedAdmission.revalidateCheckout !== undefined;
      const checkoutAnswer = preparedCheckoutRequired
        ? undefined
        : message.context?.checkoutRecovery;
      const recoveryRequest =
        checkoutAnswer === undefined
          ? undefined
          : yield* projectionStore.getRuntimeRequest(input.threadId, checkoutAnswer.requestId);
      const offer =
        recoveryRequest?.responseCapability.type === "message"
          ? recoveryRequest.responseCapability.checkoutRecovery
          : undefined;
      const answer = recoveryRequest?.answers?.[CheckoutRecovery.questionId];
      const acceptedOffer =
        checkoutAnswer !== undefined &&
        recoveryRequest?.status === "resolved" &&
        offer?.messageId === message.id &&
        (answer === checkoutAnswer.choice ||
          (Array.isArray(answer) && answer.length === 1 && answer[0] === checkoutAnswer.choice));
      const { worktreePath, branch: savedBranch } = projection.thread;
      // Jones: an automatic wake waits in the queue for the owner's choice instead of failing.
      const waitingWake =
        run.startedAt === null && WaitingWake.waitsForCheckout(message, projection.thread);
      const appliedRecovery =
        acceptedOffer &&
        offer.applied?.runId === runId &&
        offer.applied.path === worktreePath &&
        offer.applied.branch === savedBranch;
      let recoverySourcePath = appliedRecovery ? offer.worktreePath : undefined;
      let recreatedWorkspace = appliedRecovery;
      // Jones: a missing registered project root is recreated before any session uses it.
      const rootProject =
        input.nativeCreationGuard === undefined
          ? yield* beforeSession(
              "preflight",
              projectService
                .getById(projection.thread.projectId)
                .pipe(Effect.map(Option.getOrUndefined)),
            )
          : undefined;
      const rootNotice =
        rootProject === undefined
          ? null
          : yield* ProjectRootRecovery.ensureProjectRoot({
              projectId: rootProject.id,
              runId,
              workspaceRoot: rootProject.workspaceRoot,
              repositoryRemoteUrl: rootProject.repositoryIdentity?.locator.remoteUrl ?? null,
            });
      if (rootNotice !== null) {
        const event = ProjectRootRecovery.noticeEvent({
          run,
          itemId: idAllocator.derive.runSignalTurnItem({ runId, signal: rootNotice.signal }),
          nodeId: rootNode.id,
          providerThreadId: providerThread.id,
          turnItems: projection.turnItems,
          now: yield* DateTime.now,
          notice: rootNotice,
        });
        const id = yield* idAllocator.allocate.event({ threadId: input.threadId });
        yield* eventSink.writeIfRunCurrent({
          threadId: input.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: [{ id, ...event }],
        });
        projection = yield* beforeSession(
          "preflight",
          projectionStore.getTurnStartContext(input.threadId, runId),
        );
      }
      if (worktreePath !== null && !preparedCheckoutRequired) {
        if (input.nativeCreationGuard !== undefined && !(yield* fileSystem.exists(worktreePath)))
          return yield* new ProviderTurnStartError({
            runId,
            cause: "Native verified workspace disappeared; ordinary recreation is unavailable.",
          });
        const project = yield* beforeSession(
          "preflight",
          projectService
            .getById(projection.thread.projectId)
            .pipe(Effect.map(Option.getOrUndefined)),
        );
        if (project !== undefined) {
          const worktreeLayout = yield* beforeSession(
            "preflight",
            classifyManagedWorktreePath(worktreePath),
          );
          const managed = worktreeLayout !== null;
          const paths = {
            cwd: project.workspaceRoot,
            worktreePath,
            runId,
            branch: savedBranch,
          };
          const missing = managed && !(yield* fileSystem.exists(worktreePath));
          const recovery =
            appliedRecovery ||
            // The checkout came back or moved while the wake waited, so the choice no longer applies.
            (waitingWake && !WaitingWake.choiceStillFits(offer, projection.thread, missing))
              ? undefined
              : checkoutAnswer;
          const provider =
            missing && Option.isSome(instanceRegistry)
              ? yield* instanceRegistry.value.getInstance(run.modelSelection.instanceId)
              : undefined;
          const conversationAvailable =
            Option.isSome(conversations) &&
            (provider?.driverKind === "codex" || provider?.driverKind === "claudeAgent");
          const canOfferRecovery =
            missing &&
            input.nativeCreationGuard === undefined &&
            (waitingWake ||
              (message.createdBy === "user" &&
                (checkoutAnswer !== undefined ||
                  message.creationSource === "web" ||
                  message.creationSource === "mobile" ||
                  // Jones: the owner's answer to a deferred question is a server message.
                  CheckoutRecovery.isOwnerAnswer(message)) &&
                message.scheduledTaskId === undefined &&
                message.senderThreadId === undefined));
          const offerRecovery = Effect.fn("CheckoutRecovery.offer")(function* (
            failure?: string,
            failedChoice?: typeof recovery,
          ) {
            // Jones: one open question covers every wake waiting for this checkout.
            const asked = waitingWake
              ? (yield* projectionStore.getThreadRecords(input.threadId, ["runtimeRequests"]))
                  .runtimeRequests
              : [];
            const park = (question?: WaitingWake.ParkQuestion) =>
              Effect.flatMap(DateTime.now, (now) =>
                WaitingWake.park({
                  eventSink,
                  idAllocator,
                  run,
                  attemptId: attempt.id,
                  turnItems: projection.turnItems,
                  now,
                  ...(question === undefined ? {} : { question }),
                }),
              );
            if (WaitingWake.openQuestion(asked, projection.thread) !== undefined && (yield* park()))
              return;
            const questionId = WaitingWake.nextQuestionId(runId, asked);
            const source =
              failedChoice?.choice === "branch"
                ? null
                : yield* CheckoutRecreation.savedSource(
                    project.workspaceRoot,
                    worktreePath,
                    input.threadId,
                  ).pipe(Effect.orElseSucceed(() => null));
            const rememberedBranch =
              savedBranch ?? source?.branch?.replace(/^refs\/heads\//, "") ?? null;
            const branch =
              failedChoice?.choice === "branch"
                ? null
                : yield* checkoutRecovery
                    .availableBranch(project.workspaceRoot, rememberedBranch)
                    .pipe(
                      // Keep the known branch visible during a temporary remote outage.
                      Effect.orElseSucceed(() => rememberedBranch),
                    );
            const question = CheckoutRecovery.question({
              branch,
              conversationAvailable,
              ...(failure === undefined ? {} : { failure }),
              ...(failedChoice === undefined ? {} : { failedChoice: failedChoice.choice }),
            });
            const now = yield* DateTime.now;
            const record = buildUserInputRequestRecord({
              command: {
                type: "user_input_request.record",
                commandId: CommandId.make(questionId),
                threadId: input.threadId,
                runId,
                rootNodeId: rootNode.id,
                providerInstanceId: run.providerInstanceId,
                requestId: questionId,
                requestNodeId: NodeId.make(questionId),
                turnItemId: idAllocator.derive.runSignalTurnItem({
                  runId,
                  signal: `checkout-recovery-request${WaitingWake.askSuffix(runId, questionId)}`,
                }),
                question,
              },
              projection: { ...projection, runtimeRequests: [] },
              now,
              ordinal:
                Math.max(
                  0,
                  ...projection.turnItems
                    .filter((item) => item.runId === runId)
                    .map((item) => item.ordinal),
                ) + 2,
              providerTurnId: null,
            });
            if ("error" in record) return yield* admissionError(record.error);
            const recoveryQuestion = {
              ...record,
              request: {
                ...record.request,
                responseCapability: {
                  type: "message" as const,
                  checkoutRecovery: {
                    worktreePath,
                    branch: savedBranch,
                    messageId: message.id,
                    ...(rememberedBranch === null ? {} : { resumeBranch: rememberedBranch }),
                    ...(source?.head === undefined ? {} : { previousHead: source.head }),
                  },
                },
              },
            };
            // A Stop that reached the wake first ends it below, as it would any start.
            if (waitingWake && (yield* park(recoveryQuestion))) return;
            yield* writeBeforeStart({
              run,
              rootNode,
              attempt,
              turnItems: projection.turnItems,
              signal: "checkout-recovery-needed",
              status: "failed",
              now,
              providerInstanceId: run.providerInstanceId,
              itemProviderThreadId: preSessionProviderThreadId,
              item: {
                type: "error",
                title: "Checkout unavailable",
                failure: {
                  class: "provider_error",
                  code:
                    failure === undefined ? "checkout_recovery_needed" : "checkout_recovery_failed",
                  message: question.question,
                  retryable: false,
                },
              },
              ...(waitingWake ? {} : { checkoutRecovery: recoveryQuestion }),
            });
          });
          let recoveryBinding: {
            readonly path: string | null;
            readonly branch: string | null;
          } | null = null;
          if (recovery !== undefined) {
            if (
              !canOfferRecovery ||
              !acceptedOffer ||
              offer.applied !== undefined ||
              offer.worktreePath !== worktreePath ||
              offer.branch !== savedBranch ||
              (recovery.choice === "branch" && offer.resumeBranch === undefined)
            ) {
              return yield* admissionError(
                "The checkout recovery choice no longer matches this message or workspace.",
              );
            }
            yield* assertAdmission(providerThread);
            const selected = recovery.choice;
            const prepare = Effect.gen(function* () {
              if (selected === "conversation") {
                if (!conversationAvailable || Option.isNone(conversations)) {
                  return yield* admissionError("This provider cannot continue without a checkout.");
                }
                const binding = yield* conversations.value.allocate({
                  threadId: input.threadId,
                  projectId: project.id,
                  projectRoot: project.workspaceRoot,
                  reopenRetired: true,
                });
                if (binding.state !== "conversation") {
                  return yield* admissionError("The conversation workspace could not be opened.");
                }
                return { path: null, branch: offer.resumeBranch ?? savedBranch };
              }
              return yield* checkoutRecovery.attach({
                ...paths,
                branch: offer.resumeBranch ?? savedBranch,
                ...(offer.previousHead === undefined ? {} : { previousHead: offer.previousHead }),
                choice: selected,
                hold: CheckoutRecreation.holdRecoveryTarget,
                ...(worktreeLayout === "conversation" ? { classifyManagedWorktreePath } : {}),
              });
            });
            const result = yield* Effect.result(guardClaim(prepare));
            if (result._tag === "Failure") {
              if (findEffectClaimLost(result.failure) !== undefined) {
                return yield* admissionError("This run no longer owns checkout recovery.");
              }
              const detail = CheckoutRecovery.failureDetail(result.failure);
              yield* Effect.logWarning("Checkout recovery did not prepare a workspace", {
                threadId: input.threadId,
                runId,
                choice: selected,
                branch: savedBranch,
                detail,
                cause: result.failure,
              });
              yield* offerRecovery(detail, recovery);
              return;
            }
            recoveryBinding = result.success;
          }
          const recreated =
            recoveryBinding ??
            (yield* beforeSession(
              "recreation",
              CheckoutRecreation.prepareTurn({
                threadId: input.threadId,
                runId,
                projectRoot: project.workspaceRoot,
                worktree: worktreePath,
                managed,
                nativeGuarded: input.nativeCreationGuard !== undefined,
                ...(message.context?.checkoutRecreation === undefined
                  ? {}
                  : { detached: message.context.checkoutRecreation }),
              }).pipe(
                Effect.catchIf(
                  (cause) =>
                    canOfferRecovery &&
                    recovery === undefined &&
                    message.context?.checkoutRecreation === undefined &&
                    CheckoutRecovery.needsOwnerChoice(cause),
                  () => Effect.void,
                ),
                Effect.mapError((cause) => new ProviderTurnStartError({ runId, cause })),
              ),
            ));
          if (recreated === undefined) {
            yield* offerRecovery();
            return;
          }
          if (recreated !== null) {
            const recreatedBranch = recreated.branch?.replace(/^refs\/heads\//, "") ?? null;
            const now = yield* DateTime.now;
            const stamped =
              recoveryBinding === null || recoveryRequest === undefined || offer === undefined
                ? []
                : [
                    {
                      type: "runtime-request.updated" as const,
                      id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                      threadId: input.threadId,
                      nodeId: recoveryRequest.nodeId,
                      occurredAt: now,
                      payload: {
                        ...recoveryRequest,
                        responseCapability: {
                          type: "message" as const,
                          checkoutRecovery: {
                            ...offer,
                            applied: { runId, path: recreated.path, branch: recreatedBranch },
                          },
                        },
                      },
                    },
                  ];
            const committed = yield* eventSink.writeIfRunCurrent({
              threadId: input.threadId,
              runId,
              activeAttemptId: attempt.id,
              expectedStatus: "starting",
              checkoutRecreation: { worktreePath, branch: projection.thread.branch },
              events: [
                {
                  type: "thread.metadata-updated",
                  id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
                  threadId: input.threadId,
                  runId,
                  occurredAt: now,
                  payload: {
                    ...projection.thread,
                    worktreePath: recreated.path,
                    branch: recreatedBranch,
                    updatedAt: now,
                  },
                },
                ...stamped,
              ],
            });
            if (!committed.committed)
              return yield* admissionError("Checkout recovery lost its turn.");
            projection = yield* beforeSession(
              "preflight",
              projectionStore.getTurnStartContext(input.threadId, runId),
            );
            if (
              projection.thread.worktreePath !== recreated.path ||
              projection.thread.branch !== recreatedBranch
            )
              return yield* beforeSession(
                "preflight",
                Effect.fail(
                  new ProviderTurnStartError({
                    runId,
                    cause: "Checkout recreation binding changed before use.",
                  }),
                ),
              );
            recreatedWorkspace = true;
            if (recoveryBinding !== null) recoverySourcePath = worktreePath;
          }
        }
      }
      // Upstream restore remains for what the Jones owner leaves alone: pruned
      // No project folders and leftover-only folders. A native-verified
      // workspace is never restored by ordinary means.
      const recreateResult = yield* Effect.result(
        input.nativeCreationGuard === undefined &&
          projection.thread.worktreePath !== null &&
          !preparedCheckoutRequired
          ? guardClaim(
              Effect.andThen(
                assertAdmission(providerThread),
                restoreMissingWorktree(projection.thread),
              ),
            )
          : Effect.void,
      );
      if (recreateResult._tag === "Failure") {
        if (input.willRetry === true) return yield* recreateResult.failure;
        const { worktreePath } = projection.thread;
        // Git can refuse the checkout, e.g. while the branch is checked out in the project folder.
        // A folder still missing gets the same recovery as one the provider finds missing.
        const stillMissing =
          worktreePath !== null &&
          !(yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true)));
        yield* settleStartFailure({
          signal: "worktree-recreate-failure",
          title: "Couldn't recreate thread workspace",
          error: recreateResult.failure,
          ...(stillMissing
            ? { code: WORKSPACE_MISSING_ERROR_CODE, message: missingWorkspaceMessage(worktreePath) }
            : { message: recreateResult.failure.message }),
        });
        return;
      }
      if (recreateResult.success !== undefined)
        yield* worktreeRestore.markSetupPending(recreateResult.success.worktreePath);
      // A native-creation start never runs a setup before its provider use.
      const recreated =
        recreateResult.success ??
        (input.nativeCreationGuard === undefined
          ? yield* worktreeRestore.pendingSetup(projection.thread)
          : undefined);
      if (recreated !== undefined) {
        const { project, worktreePath } = recreated;
        // Opening the setup terminal takes its own workspace lease.
        return {
          worktreeSetup: Effect.gen(function* () {
            yield* assertAdmission(providerThread);
            yield* captureProvenance({
              threadId: input.threadId,
              reason: "recreate",
              createdBy: "system",
              runId,
            });
            const setup = Effect.gen(function* () {
              const script = yield* setupScripts.runForThread({
                threadId: projection.thread.id,
                projectId: project.id,
                projectCwd: project.workspaceRoot,
                worktreePath,
                project,
                observeCompletion: {},
              });
              if (script.status === "started" && script.completion) {
                if (script.async) {
                  // A composer may have scanned the worktree before the script linked its skills.
                  yield* script.completion.pipe(
                    Effect.andThen(() =>
                      Option.isSome(providerRegistry)
                        ? providerRegistry.value.rescanWorkspace(worktreePath)
                        : Effect.void,
                    ),
                    Effect.forkDetach,
                  );
                } else {
                  const { exitCode } = yield* script.completion;
                  if (Option.isSome(providerRegistry)) {
                    yield* providerRegistry.value.rescanWorkspace(worktreePath);
                  }
                  if (exitCode !== 0)
                    return yield* new WorktreeSetupScriptFailedError({ worktreePath, exitCode });
                }
              }
              yield* worktreeRestore.setupDone(worktreePath);
            });
            const setupResult = yield* guardClaim(
              Effect.result(
                worktreeRestore.runSetupOnce(worktreePath, setup, {
                  recreated: recreateResult.success !== undefined,
                }),
              ),
            );
            if (setupResult._tag === "Failure") {
              yield* settleStartFailure({
                signal: "worktree-setup-failure",
                title: "Couldn't set up restored workspace",
                error: setupResult.failure,
                message: setupResult.failure.message,
              });
              return false;
            }
            yield* assertAdmission(providerThread);
            // Jones: the start after setup stays pinned to the attempt that ran it.
            return { expectedAttemptId: attempt.id };
          }),
        };
      }
      // Jones: a lifecycle-managed workspace resumes its original native
      // transition at the start boundary before any provider use.
      yield* WorkspaceLifecycle.beforeUse({
        threadId: input.threadId,
        boundary: "start",
        fallback: { id: `turn-start:${runId}`, request: { runId, threadId: input.threadId } },
      }).pipe(Effect.mapError((cause) => new ProviderTurnStartError({ runId, cause })));
      yield* captureProvenance({
        threadId: input.threadId,
        reason: recreatedWorkspace ? "recreate" : "reference",
        createdBy: "system",
        runId,
      });
      const inheritedBackgroundTurnItems = yield* beforeSession(
        "preflight",
        projectionStore.getInheritedBackgroundTurnItems({
          threadId: projection.thread.id,
          currentProviderThreadId: providerThread.id,
          currentRunOrdinal: run.ordinal,
        }),
      );
      const revalidateReplacement = Effect.gen(function* () {
        const current = yield* projectionStore
          .getTurnStartContext(run.threadId, runId)
          .pipe(
            Effect.mapError(
              (cause) => new ExecutionSessionRevalidationUnavailableError({ runId, cause }),
            ),
          );
        const latest = current.runs.find((candidate) => candidate.id === runId);
        if (
          latest?.activeAttemptId !== attempt.id ||
          latest.status !== "starting" ||
          latest.providerThreadId !== providerThread.id ||
          latest.providerInstanceId !== run.providerInstanceId ||
          !modelSelectionsEqual(latest.modelSelection, run.modelSelection) ||
          current.thread.archivedAt !== null ||
          current.thread.deletedAt !== null ||
          current.thread.settledAt !== null
        )
          return yield* new ExecutionSessionRevalidationError({
            runId,
            cause: "The original attempt or selection changed during retirement.",
          });
      });
      yield* assertAdmission(providerThread);
      if (Option.isNone(selectionTransitions))
        return yield* new ProviderTurnStartError({
          runId,
          cause: "Provider session preparation is unavailable.",
        });
      const authoredHandoff = yield* authorPortableHandoff({
        projection,
        run,
        destination: providerThread,
        projectionStore,
        sessions: providerSessions,
        revalidate: guardClaim(
          revalidateReplacement.pipe(Effect.andThen(capturedAdmission.revalidate)),
        ),
        assertStartAllowed: Effect.suspend(() =>
          eventSink.assertRuntimeStopStartAllowed({ threadId: run.threadId, runId }),
        ),
        persist: Effect.fn("ProviderTurnStartService.persistAuthoredHandoff")(function* (handoff) {
          const now = yield* DateTime.now;
          const result = yield* writeWithStartClaim(
            {
              threadId: run.threadId,
              runId,
              activeAttemptId: attempt.id,
              expectedStatus: "starting",
              expectedProviderThreadId: providerThread.id,
              events: [
                {
                  id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
                  type: "context-handoff.updated",
                  threadId: run.threadId,
                  runId,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...handoff, updatedAt: now },
                },
              ],
            },
            true,
          );
          return result.committed;
        }),
      });
      if (authoredHandoff !== null)
        handoffs = handoffs.map((handoff) =>
          handoff.id === authoredHandoff.id ? authoredHandoff : handoff,
        );
      if (
        Option.isSome(conversations) &&
        projection.thread.lineage.parentThreadId !== null &&
        run.workspacePreparation === undefined &&
        projection.thread.worktreePath === null
      ) {
        yield* conversations.value.inherit(
          projection.thread.id,
          projection.thread.lineage.parentThreadId,
        );
      }
      // Jones: a private folder that cannot host this turn is replaced before its session retires.
      const conversationFolder =
        !preparedCheckoutRequired &&
        Option.isSome(conversations) &&
        projection.thread.worktreePath === null
          ? yield* prepareConversationTurn({
              conversations: conversations.value,
              projections: projectionStore,
              sessions: providerSessions,
              projection,
              providerSessionId: providerThread.providerSessionId,
            }).pipe(guardClaim, Effect.result)
          : undefined;
      if (conversationFolder?._tag === "Failure") {
        if (yield* parkStart(ParkedStart.startBlocker(conversationFolder.failure))) return;
        if (input.willRetry === true) return yield* conversationFolder.failure;
        yield* settleStartFailure({
          signal: "conversation-workspace-failure",
          title: "Couldn't open conversation workspace",
          error: conversationFolder.failure,
        });
        return;
      }
      const folderNotice = conversationFolder?.success.notice ?? null;
      if (folderNotice !== null) {
        const event = ProjectRootRecovery.noticeEvent({
          run,
          itemId: idAllocator.derive.runSignalTurnItem({ runId, signal: folderNotice.signal }),
          nodeId: rootNode.id,
          providerThreadId: providerThread.id,
          turnItems: projection.turnItems,
          now: yield* DateTime.now,
          notice: folderNotice,
        });
        const id = yield* idAllocator.allocate.event({ threadId: input.threadId });
        yield* eventSink.writeIfRunCurrent({
          threadId: input.threadId,
          runId,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: [{ id, ...event }],
        });
      }
      const preparation = yield* prepareExecutionSession(
        run,
        providerThread,
        projection,
        revalidateReplacement.pipe(
          Effect.andThen(
            capturedAdmission.revalidate.pipe(
              Effect.mapError((cause) => new ExecutionSessionRevalidationError({ runId, cause })),
            ),
          ),
        ),
        recoverySourcePath ?? conversationFolder?.success.previousPath ?? undefined,
      ).pipe(
        Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, providerSessions),
        Effect.provideService(EventSink.EventSinkV2, eventSink),
        Effect.provideService(
          ProviderSwitchService.ProviderSwitchServiceV2,
          selectionTransitions.value,
        ),
        guardClaim,
        Effect.result,
      );
      if (preparation._tag === "Failure") {
        // Pending proof has its own admission budget, outside ordinary startup retries.
        const failure = preparation.failure;
        if (yield* parkStart(ParkedStart.startBlocker(failure))) return;
        const retirement = isWriterRetirementWaitExpired(failure)
          ? failure
          : "cause" in failure
            ? failure.cause
            : undefined;
        const expired = isWriterRetirementWaitExpired(retirement) ? retirement : undefined;
        if (
          expired === undefined &&
          input.willRetry === true &&
          !terminalStartFailure(preparation.failure)
        )
          return yield* preparation.failure;
        yield* settleStartFailure({
          signal: "provider-writer-retirement-failure",
          title:
            expired === undefined
              ? "Previous provider writer could not retire"
              : "Previous provider is still releasing this conversation",
          ...(expired !== undefined || failure._tag === "WorkspaceRecoveryProviderBusyError"
            ? { message: expired?.message ?? failure.message }
            : {}),
          error: preparation.failure,
        });
        return;
      }
      if (preparation.success.providerSessionId !== providerThread.providerSessionId) {
        // Capture again only after the helper's guarded durable replacement. The
        // same worker claim and original accepted receipt must still authorize it.
        const replacementAdmission = yield* admissionService.value.capture({
          threadId: input.threadId,
          run,
          attemptId: attempt.id,
          providerThread: preparation.success,
        });
        if (replacementAdmission.nativeCreationGuard !== capturedAdmission.nativeCreationGuard)
          return yield* admissionError("Replacement admission changed the original native guard.");
        capturedAdmission = replacementAdmission;
      }
      providerThread = preparation.success;
      const providerSessionId = providerThread.providerSessionId;
      if (providerSessionId === null)
        return yield* new ProviderTurnStartError({
          runId,
          cause: "Prepared execution session has no session identity.",
        });
      const runControls = makeRunControls({
        threadId: projection.thread.id,
        runId: run.id,
        attemptId: attempt.id,
        providerThreadId: providerThread.id,
        runOrdinal: run.ordinal,
        worktreePath: projection.thread.worktreePath,
        inheritedBackgroundTurnItems,
      });
      const { isCurrentAttemptInStatus } = runControls;

      if (
        !preparedCheckoutRequired &&
        Option.isSome(conversations) &&
        projection.thread.worktreePath === null
      ) {
        const shared = yield* conversations.value.lookup(projection.thread.id);
        if (shared?.state === "attached" && shared.ownerThreadId !== projection.thread.id) {
          yield* assertAdmission(providerThread);
          yield* conversations.value.attachForTurn(
            projection.thread.id,
            run.id,
            providerMessage.text,
            providerMessage.attachments,
          );
          return;
        }
      }
      const conversationTurnResult =
        !preparedCheckoutRequired &&
        Option.isSome(conversations) &&
        projection.thread.worktreePath === null
          ? yield* conversations.value.startTurn(projection.thread.id, run.id).pipe(Effect.result)
          : undefined;
      if (conversationTurnResult?._tag === "Failure") {
        if (input.willRetry === true) return yield* conversationTurnResult.failure;
        yield* settleStartFailure({
          signal: "conversation-workspace-failure",
          title: "Couldn't open conversation workspace",
          error: conversationTurnResult.failure,
        });
        return;
      }
      const conversationTurn = conversationTurnResult?.success ?? null;
      if (conversationTurn !== null) {
        const instance = Option.isSome(instanceRegistry)
          ? yield* instanceRegistry.value.getInstance(run.modelSelection.instanceId)
          : undefined;
        if (instance?.driverKind !== "codex" && instance?.driverKind !== "claudeAgent") {
          if (Option.isNone(conversations))
            return yield* admissionError("Conversation attachment is unavailable.");
          yield* ConversationPolicy.observeEagerFallback({
            threadId: projection.thread.id,
            runId,
            driver: instance?.driverKind ?? "unavailable",
            reason: "eager: resumed adapter has no conversation proof",
          });
          yield* assertAdmission(providerThread);
          yield* conversations.value.attachForTurn(
            projection.thread.id,
            run.id,
            providerMessage.text,
            providerMessage.attachments,
          );
          return;
        }
      }
      // Jones: a conversation turn can bind a workspace after the shared check, so read it again.
      const resolvedPolicy =
        sharedPolicy !== undefined && conversationTurn === null
          ? sharedPolicy
          : yield* resolvePolicy;
      if (resolvedPolicy._tag === "Failure") {
        const error = resolvedPolicy.failure;
        if (error._tag !== "RuntimePolicyAboveCeilingError") return yield* error;
        yield* settleStartFailure({
          signal: "runtime-mode-above-ceiling",
          title: "Thread mode is above the policy limit",
          error,
          message: error.message,
        });
        return;
      }
      const autoAccountDigest = yield* (
        eventSink.readAutoAccountBinding?.(input.threadId, run.modelSelection.instanceId) ??
        Effect.undefined
      );
      const resolvedRuntimePolicy = {
        ...resolvedPolicy.success,
        ...(conversationTurn === null ? {} : { cwd: conversationTurn.binding.path }),
        ...(autoAccountDigest === undefined ? {} : { autoAccountDigest }),
      };
      if (
        input.autoReplacement &&
        (resolvedRuntimePolicy.cwd !== input.autoReplacement.cwd ||
          autoAccountDigest !== input.autoReplacement.binding.digest)
      )
        return yield* admissionError("The Codex Auto workspace or account changed.");
      const replaceRefusal = (
        error: unknown,
        currentRun: OrchestrationV2Run,
        currentAttempt: OrchestrationV2RunAttempt,
        currentProvider: OrchestrationV2ProviderThread,
      ) =>
        autoAccountDigest === undefined ||
        resolvedRuntimePolicy.cwd == null ||
        guarded ||
        continuityRequired ||
        capturedAdmission.nativeCreationGuard !== undefined ||
        selectedProviderThread.nativeThreadRef !== null ||
        isSlashCommandMessage(providerMessage)
          ? Effect.succeed(false)
          : codexAuto
              .replace(
                {
                  thread: projection.thread,
                  run: currentRun,
                  attempt: currentAttempt,
                  provider: currentProvider,
                  digest: autoAccountDigest,
                  cwd: resolvedRuntimePolicy.cwd,
                  revalidate: Effect.fn("ProviderTurnStartService.revalidateCodexRefusal")(
                    function* (owner) {
                      if (owner !== currentProvider) {
                        capturedAdmission = yield* admissionService.value.capture({
                          threadId,
                          run: currentRun,
                          attemptId: currentAttempt.id,
                          providerThread: owner,
                        });
                      }
                      yield* assertAdmission(owner);
                      if (continuityRequired)
                        return yield* admissionError("Goal continuity is held.");
                    },
                  ),
                },
                error,
              )
              .pipe(
                Effect.map((replacement) => {
                  if (replacement === undefined) return false;
                  onRebound(replacement);
                  return true;
                }),
              );
      const revalidatePreparedCheckout = () =>
        capturedAdmission.revalidateCheckout?.(resolvedRuntimePolicy.cwd) ?? Effect.void;
      yield* revalidatePreparedCheckout();
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      const existingSessionProjection = projection.providerSessions.find(
        (candidate) => candidate.id === providerSessionId,
      );
      // A run that ended without completing can leave its provider turn projected as
      // running when the agent ignored Stop or an interrupt timed out. Every attempt
      // of such a run owns a possible abandoned turn, including attempts a steering
      // restart superseded, and the session cannot be reused until those turns stop.
      const abandonedTurns = abandonedProviderTurns(projection, run, providerThread.id);
      const abandonedTurn = abandonedTurns.at(-1)?.turn;
      let providerTurns = projection.providerTurns;
      if (abandonedTurn !== undefined) {
        const liveSession = yield* providerSessions.get(providerSessionId);
        if (Option.isSome(liveSession)) {
          // The run already ended without stopping its provider — a failed start, an
          // ignored Stop, or an interrupt that never confirmed. Recover that exact
          // turn before reusing its native conversation.
          const recovered = yield* Effect.result(
            liveSession.value
              .interruptTurn({
                providerThread,
                providerTurnId: abandonedTurn.id,
                requestRuntimeRestart: true,
                // Jones: recovering an abandoned turn keeps its native goal.
                preserveGoal: true,
              })
              .pipe(guardClaim),
          );
          if (recovered._tag === "Failure") {
            if (input.willRetry === true && !terminalStartFailure(recovered.failure))
              return yield* recovered.failure;
            yield* settleStartFailure({
              signal: "provider-turn-recovery-failure",
              title: "Provider turn recovery failed",
              error: recovered.failure,
            });
            return;
          }
        }
        const completedAt = yield* DateTime.now;
        const repairEvents = yield* Effect.forEach(abandonedTurns, ({ turn, run: abandonedRun }) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "provider-turn.updated" as const,
              threadId: projection.thread.id,
              runId: abandonedRun.id,
              nodeId: turn.nodeId,
              providerInstanceId: abandonedRun.providerInstanceId,
              occurredAt: completedAt,
              payload: { ...turn, status: "interrupted" as const, completedAt },
            };
          }),
        );
        const repaired = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          keepEndedProviderTurns: true,
          events: repairEvents,
        });
        if (!repaired.committed) return;
        // The provider reported how a turn ended while this start waited for it to stop. That can
        // change what this start must send, so read the stored outcome.
        if (repaired.storedEvents.length < repairEvents.length) return EARLIER_TURN_ENDED;
        const repairedTurns = new Map(
          repairEvents.map((event) => [event.payload.id, event.payload]),
        );
        providerTurns = providerTurns.map((turn) => repairedTurns.get(turn.id) ?? turn);
      }
      if (admissionValid && !(yield* admissionValid)) return RETRY_ADMISSION;
      const sourceOrdinalWithinScope = yield* findBaselineSourceOrdinal(
        projection.runs,
        run,
        (messageId) =>
          projectionStore
            .getTurnItem({ threadId, itemId: idAllocator.derive.userTurnItem({ messageId }) })
            .pipe(Effect.orElseSucceed(() => null)),
        (checkpointId) => {
          const filter: ProjectionStore.ProjectionRecordFilter & {
            readonly checkpointIds: ReadonlyArray<typeof checkpointId>;
          } = { checkpointIds: [checkpointId] };
          return projectionStore.getThreadRecords(threadId, ["checkpoints"], filter).pipe(
            Effect.map(({ checkpoints }) => ({
              checkpoints: checkpoints.filter((candidate) => candidate.id === checkpointId),
            })),
            Effect.orElseSucceed(() => ({ checkpoints: [] })),
          );
        },
      );
      // A restarted run may already have edited the checkout. Even if its initial capture
      // timed out, keep the previous checkpoint as the fallback instead of snapshotting those edits.
      const baseline =
        run.startedAt !== null
          ? Effect.void
          : yield* runExecution.forkBaseline({
              appThread: projection.thread,
              run,
              checkpointScope,
              sourceOrdinalWithinScope,
            });
      const keepWarm = isWorkModeKeepWarm(message);
      const plannedWorkResume =
        keepWarm &&
        Option.isSome(plannedContinuity) &&
        (yield* plannedContinuity.value
          .allowWorkStart(projection.thread.id, message.id)
          .pipe(Effect.orElseSucceed(() => false)));
      const replacementCurrent = yield* guardClaim(revalidateReplacement).pipe(Effect.result);
      if (replacementCurrent._tag === "Failure") {
        if (input.willRetry === true && !terminalStartFailure(replacementCurrent.failure))
          return yield* replacementCurrent.failure;
        yield* settleStartFailure({
          signal: "provider-selection-changed-before-open",
          title: "Provider selection changed before opening",
          error: replacementCurrent.failure,
        });
        return;
      }
      const withProviderStart = StartAdmission.withProviderStart(
        providerThread.driver === "opencode" || providerThread.driver === "claudeAgent"
          ? eventSink.claudeStarts
          : undefined,
        run,
        attempt.id,
        () => admissionError("The provider start was stopped."),
      );
      const withOpeningStart =
        providerThread.driver === "claudeAgent" ? <A>(effect: A) => effect : withProviderStart;
      const admitOpen = () =>
        revalidatePreparedCheckout().pipe(Effect.andThen(assertAdmission(providerThread)));
      yield* admitOpen();
      const brokenNativeThread =
        providerThread.status === "error" &&
        !keepWarm &&
        !manualResume &&
        !guarded &&
        !preserveNativeConversation &&
        !continuityRequired &&
        capturedAdmission.nativeCreationGuard === undefined;
      const initialNativeThreadId = brokenNativeThread
        ? undefined
        : providerThread.nativeThreadRef?.nativeId;
      const fullTurnRecords = yield* Effect.cached(
        projection.omittedCompletedRuns
          ? projectionStore.getThreadRecords(threadId, ["runs", "attempts", "providerTurns"])
          : Effect.succeed({
              runs: projection.runs,
              attempts: projection.attempts,
              providerTurns: projection.providerTurns,
            }),
      );
      const deliveredHere = (turn: OrchestrationV2ThreadProjection["providerTurns"][number]) =>
        turn.providerThreadId === providerThread.id && isDeliveredProviderTurn(turn);
      const hasDeliveredTurn = projection.providerTurns.some(deliveredHere);
      const importedProviderThreadId =
        initialNativeThreadId == null
          ? undefined
          : idAllocator.derive.providerThread({
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              nativeThreadId: initialNativeThreadId,
            });
      // An imported session whose history was never copied and that ran no turn here: T3 holds
      // nothing to carry into a fresh session, so a reply there would start an unrelated conversation.
      const requireExistingSession =
        importedProviderThreadId !== undefined &&
        providerThread.forkedFrom === null &&
        (providerThread.id === importedProviderThreadId ||
          providerThread.id ===
            IdAllocator.deriveReimportedProviderThread(
              importedProviderThreadId,
              projection.thread.id,
            )) &&
        projection.thread.historyOrigin !== "v1_import" &&
        !hasDeliveredTurn &&
        // The start window holds only some completed runs, so it can leave out an older delivered turn.
        !(yield* fullTurnRecords).providerTurns.some(deliveredHere);
      // Opened without the broken native id, a session that was not live starts fresh.
      const opensFreshSession =
        brokenNativeThread &&
        providerThread.nativeThreadRef !== null &&
        !(yield* providerSessions.isLive(providerSessionId));
      const openSession =
        keepWarm && !plannedWorkResume
          ? providerSessions.get(providerSessionId).pipe(
              Effect.flatMap((live) =>
                Option.isSome(live) && providerThread.nativeThreadRef !== null
                  ? Effect.succeed(live.value)
                  : Effect.fail(
                      new ProviderSessionManager.ProviderSessionOpenError({
                        instanceId: run.providerInstanceId,
                        providerSessionId,
                        cause: "Keep-warm requires the existing live provider conversation.",
                      }),
                    ),
              ),
            )
          : providerSessions.open({
              threadId: projection.thread.id,
              initialTurnAllowsPromptSuggestions: canSuggestPrompt({
                appThread: projection.thread,
                message,
                resume: manualResume,
                restartContinuationOfRunId: run.restartContinuationOfRunId,
              }),
              providerSessionId,
              revalidateStartAdmission: admitOpen(),
              expectedDriver: providerThread.nativeThreadRef?.driver ?? providerThread.driver,
              ...(capturedAdmission.nativeCreationGuard === undefined
                ? {}
                : {
                    nativeCreationGuard: capturedAdmission.nativeCreationGuard,
                  }),
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              ...(existingSessionProjection === undefined
                ? {}
                : { resumeFromSession: existingSessionProjection }),
              ...(initialNativeThreadId == null ? {} : { initialNativeThreadId }),
              ...(requireExistingSession ? { requireExistingSession } : {}),
              ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
                ? {}
                : {
                    initialProviderItemIdentityVersion:
                      providerThread.nativeMetadata.itemIdentityVersion,
                  }),
            });
      // Jones: this start can run again after here, to pick up a native fork for example. What the
      // session did may have reached the agent, so no later refusal may wait.
      unsent.proven = false;
      const sessionResult = yield* openSession.pipe(withOpeningStart, Effect.result);
      if (sessionResult._tag === "Failure") {
        const failure = sessionResult.failure;
        const requiresSignIn =
          "cause" in failure &&
          isProviderAdapterOpenSessionError(failure.cause) &&
          failure.cause.requiresSignIn === true;
        const workspaceMissing = failure._tag === "ProviderWorkspaceMissingError";
        if (
          input.willRetry === true &&
          !requiresSignIn &&
          !workspaceMissing &&
          findSteerFailure(failure) === undefined &&
          !terminalStartFailure(failure)
        )
          return yield* failure;
        yield* settleStartFailure({
          signal: "provider-session-open-failure",
          title: "Provider session failed to open",
          error: failure,
          ...(workspaceMissing
            ? { code: WORKSPACE_MISSING_ERROR_CODE, message: failure.message }
            : {}),
        });
        return;
      }
      const rawSession = sessionResult.success;
      const session = {
        ...rawSession,
        get providerSession() {
          return rawSession.providerSession;
        },
        ensureThread: (value: Parameters<typeof rawSession.ensureThread>[0]) =>
          admitOpen().pipe(
            Effect.andThen(
              rawSession.ensureThread({
                ...value,
                ...(capturedAdmission.nativeCreationGuard === undefined
                  ? {}
                  : { nativeCreationGuard: capturedAdmission.nativeCreationGuard }),
              }),
            ),
            Effect.provideService(StartAdmission.CurrentRevalidation, admitOpen()),
            withOpeningStart,
          ),
        resumeThread: (value: Parameters<typeof rawSession.resumeThread>[0]) =>
          admitOpen().pipe(
            Effect.andThen(rawSession.resumeThread(value)),
            Effect.provideService(StartAdmission.CurrentRevalidation, admitOpen()),
          ),
        forkThread: (value: Parameters<typeof rawSession.forkThread>[0]) =>
          admitOpen().pipe(
            Effect.andThen(rawSession.forkThread(value)),
            Effect.provideService(StartAdmission.CurrentRevalidation, admitOpen()),
            withOpeningStart,
          ),
      };
      if (!(yield* isCurrentAttemptInStatus("starting"))) return;
      // Left ready, a skipped summary makes every later start read the whole thread, and a
      // compaction that moves the session would send it again.
      const heldHandoffs = projection.contextHandoffs.filter(
        (handoff) => handoff.status === "ready" && isHeldByNativeSession(handoff),
      );
      if (heldHandoffs.length > 0 && !(yield* retireHandoffs(heldHandoffs)).committed) return;
      // Upstream prepared compaction: a session compacted in the background moves
      // to its compacted native thread before this turn, then the start reruns.
      const preparedCompaction =
        session.applyPreparedCompaction === undefined ||
        unsettledStoppedProviderTurn(
          { runs: projection.runs, providerTurns },
          run,
          providerThread,
        ) !== undefined ||
        abandonedTurn !== undefined ||
        nativeForkTransfer !== undefined ||
        handoffs.length > 0 ||
        sideChatHandoff !== undefined ||
        manualResume ||
        run.freshContext === true ||
        run.restartContinuationOfRunId !== undefined ||
        attempt.reason === "steering_restart" ||
        providerThread.status === "error" ||
        projection.runs.some(
          (other) =>
            other.id !== run.id &&
            other.providerThreadId === providerThread.id &&
            isActiveRun(other),
        )
          ? undefined
          : yield* backgroundCompactions.ready(providerThread.id);
      if (preparedCompaction !== undefined) {
        const applied = yield* applyPreparedCompaction({
          compaction: preparedCompaction,
          applyPreparedCompaction: session.applyPreparedCompaction!,
          discard: session.discardPreparedCompaction,
          sessionThreshold: yield* (
            session.compactionThreshold?.(preparedCompaction.sourceNativeThreadId) ??
            Effect.undefined
          ),
          blocked: session.preparedCompactionBlocked?.(providerThread) ?? Effect.succeed(false),
          message: isCompactionCommandMessage(providerMessage)
            ? "compaction"
            : isSlashCommandMessage(providerMessage)
              ? "other_slash"
              : "normal",
          run,
          rootNode,
          attempt,
          providerThread,
          projection: { ...projection, ...(yield* fullTurnRecords) },
          driver: session.driver,
        });
        if (applied === "settled" || applied === "stopped") return;
        if (applied === "switched") {
          yield* baseline;
          return CUT_TURN_SETTLED;
        }
      }
      const loadFromProvider = Effect.fn("ProviderTurnStartService.loadFromProvider")(function* (
        load: Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapter.ProviderAdapterError>,
      ) {
        const loaded = yield* Effect.result(guardClaim(load));
        if (loaded._tag === "Success") return loaded.success;
        if (yield* replaceRefusal(loaded.failure, run, attempt, providerThread)) {
          yield* baseline;
          return undefined;
        }
        const uncertainHistoryDelivery =
          isProviderAdapterTurnStartError(loaded.failure) &&
          isContextHandoffDeliveryUncertain(loaded.failure.cause);
        if (
          input.willRetry === true &&
          !uncertainHistoryDelivery &&
          !CodexAuto.refusedCodexVerification(loaded.failure) &&
          !outcomeUnknown(loaded.failure) &&
          !terminalStartFailure(loaded.failure) &&
          findSteerFailure(loaded.failure) === undefined &&
          !ProviderAdapter.hasUnknownRuntimeBinding(loaded.failure)
        ) {
          return yield* loaded.failure;
        }
        yield* settleStartFailure({
          signal: "provider-thread-load-failure",
          title: "Provider turn failed to start",
          error: loaded.failure,
        });
        return undefined;
      });
      let effectiveHandoffs = handoffs;
      let resumeFellBack = false;
      const slashCommand = isSlashCommandMessage(providerMessage);
      const followUp = resumeSource ?? run;
      const opensThread =
        followUp.ordinal === 1 &&
        !projection.attempts.some(
          (candidate) => candidate.runId === followUp.id && candidate.reason === "steering_restart",
        );
      const promptMessage = withMessageReferences(providerMessage, session, opensThread);
      // Keep the item ID in the handoff so the next turn knows the retry delivered it.
      const historyWithPromptReference = (
        items: ReadonlyArray<ProjectionStore.ProviderSwitchHistoryItem>,
      ) =>
        promptMessage.text === providerMessage.text
          ? items
          : items.map((item) =>
              "type" in item &&
              item.type === "user_message" &&
              item.messageId === providerMessage.id
                ? { ...item, text: promptMessage.text }
                : item,
            );
      const { promptText, promptAttachments, carriedSteerMessageIds } = yield* restartSteerPrompt({
        commandReceipts,
        eventSink,
        run,
        outbox,
        attempt,
        attempts: projection.attempts,
        providerMessage: promptMessage,
        manualResume,
        session,
        ingressProvenance: Option.getOrUndefined(ingressProvenance),
      }).pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore));
      const messageText =
        manualResume && unsentResumeMessage === undefined
          ? ""
          : slashCommand
            ? providerMessage.text
            : (conversationTurn === null ? "" : `${conversationTurn.context}\n\n`) +
              // Upstream: carried restart steers precede this message, each with its sender note.
              workModeProviderPrompt(promptText);
      const goalDriver =
        session.driver === "codex" ||
        session.driver === "claudeAgent" ||
        session.providerSession.capabilities.turns.supportsNativeGoals === true;
      const goalCommand = goalDriver && parseGoalCommand(providerMessage) !== null;
      // Part of the user text, so every way a turn starts carries it, after the user's own words.
      const outputSuffix =
        run.outputSchema === undefined || goalCommand || isProviderCommand(providerMessage)
          ? ""
          : `\n\n${outputInstructions(run.outputSchema)}`;
      const request = messageText + outputSuffix;
      // Added here, not to the stored wake: the snooze can start or end while the wake is queued.
      const wakeSource = providerMessage.notification?.source;
      const userText =
        wakeSource?.kind === "monitor" &&
        wakeSource.pullRequest !== undefined &&
        projection.thread.snoozedUntil != null &&
        DateTime.formatIso(projection.thread.snoozedUntil) === INDEFINITE_SNOOZE_UNTIL
          ? `${request}\n\n${SNOOZED_WAKE_NOTE}`
          : request;
      // A scheduled side session can leave the last visible answer outside the conversation we resume.
      // An undelivered send stays in the retry handoff until a prompt reaches the provider.
      const earlierRuns = projection.runs.filter((source) => source.ordinal < followUp.ordinal);
      let firstSend = followUp;
      const unsentRuns: Array<typeof run> = [];
      let previous = earlierRuns.pop();
      while (
        previous !== undefined &&
        previous.ordinal === firstSend.ordinal - 1 &&
        previous.status === "failed" &&
        !previous.freshContext &&
        previous.providerThreadId === providerThread.id &&
        !deliveredRunIds().has(previous.id)
      ) {
        firstSend = previous;
        unsentRuns.push(previous);
        previous = earlierRuns.pop();
      }
      const eligibleReply = (reply: typeof message) =>
        reply.createdBy === "user" &&
        reply.scheduledTaskId === undefined &&
        reply.notification === undefined &&
        !reply.context?.records.some((record) => record.kind === "response") &&
        !isSlashCommandMessage(reply);
      let scheduledContext = "";
      // An answered question continued a scheduled session, whose reply the conversation never saw.
      const continuedScheduledSession = (continued: typeof run) => {
        const session = projection.providerThreads.find(
          (candidate) => candidate.id === continued.providerThreadId,
        );
        const first = projection.runs.find(
          (candidate) => candidate.ordinal === session?.firstRunOrdinal,
        );
        return first !== undefined && isScheduledFreshRun(first, projection.turnItems);
      };
      let previousIsScheduled = false;
      if (
        previous !== undefined &&
        previous.ordinal === firstSend.ordinal - 1 &&
        previous.status === "completed" &&
        previous.providerThreadId !== providerThread.id &&
        // An answer continuing the session that asked replies to its question, not to this report.
        providerMessage.askingProviderThreadId !== providerThread.id &&
        previous.completedAt !== null &&
        DateTime.isGreaterThanOrEqualTo(firstSend.requestedAt, previous.completedAt) &&
        !run.freshContext &&
        !followUp.freshContext &&
        (!manualResume ||
          (unsentResumeMessage !== undefined && !deliveredRunIds().has(followUp.id))) &&
        attempt.reason !== "steering_restart" &&
        eligibleReply(providerMessage) &&
        (previous.freshContext === true ||
          (previousIsScheduled = continuedScheduledSession(previous)))
      ) {
        // Let read failures stop the turn. Sending a bare confirmation could approve an older offer.
        const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemRunIds: [previous.id],
          turnItemTypes: ["user_message", "assistant_message", "user_input_request"],
        });
        // The retry handoff carries every unsent message, so each may be the reply to this report.
        const replies = [
          providerMessage,
          ...(yield* Effect.forEach(unsentRuns, (unsent) =>
            projectionStore.getRunMessage(threadId, unsent.id),
          )),
        ];
        const original = replies.at(-1);
        if (
          original &&
          eligibleReply(original) &&
          (previousIsScheduled || isScheduledFreshRun(previous, turnItems))
        ) {
          const answer = turnItems.findLast(
            (item) =>
              item.type === "assistant_message" &&
              item.providerThreadId === previous.providerThreadId,
          );
          // Beside this report, a "yes" to a question another run asked could pass for approving it.
          const repliesToReport = replies.some(
            (reply) =>
              reply !== undefined &&
              eligibleReply(reply) &&
              (!reply.id.startsWith("async-answer:") ||
                reply.askingProviderThreadId === previous.providerThreadId ||
                turnItems.some(
                  (item) =>
                    item.type === "user_input_request" &&
                    reply.id === `async-answer:${item.requestId}`,
                )),
          );
          if (
            repliesToReport &&
            answer?.type === "assistant_message" &&
            answer.status === "completed" &&
            !answer.streaming &&
            answer.phase !== "commentary" &&
            answer.phase !== "partial_answer"
          ) {
            scheduledContext = scheduledResponseContext(answer.text);
          }
        }
      }
      // The provider turn marks cancellation work delivered; restart continuations use their own text or resume natively.
      const noteContinuation = isRestartNoteContinuation(
        run,
        projection.runs,
        projection.providerTurns,
        projection.attempts,
      );
      const compactionMessageIds = () => commandMessageIds;
      const restartCancelledWork = pendingRestartCancelledBackgroundWork({
        runs: projection.runs,
        providerTurns: projection.providerTurns,
        compactionMessageIds,
        run,
        attempts: projection.attempts,
      });
      // The turn start context omits settled tasks, so read them only after a Stop disposed some.
      // A failed read fails the start: a turn that ran without the note would count as telling it.
      const stoppedRunIds = stoppedRunIdsOnProviderThread(projection.runs, run.providerThreadId);
      const interruptedTasks =
        stoppedRunIds.length === 0 || compactionMessageIds().has(run.userMessageId)
          ? []
          : (yield* projectionStore.getThreadRecords(projection.thread.id, ["subagents"], {
              subagentRunIds: stoppedRunIds,
              subagentStatuses: ["interrupted"],
            })).subagents;
      const pendingTasks = (
        records: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
      ) =>
        pendingStoppedDelegatedTasks({
          ...records,
          providerThreadId: run.providerThreadId,
          compactionMessageIds: compactionMessageIds(),
          subagents: interruptedTasks,
        });
      // A held queue can complete last even though an earlier completion was requested later.
      const candidates = interruptedTasks.length === 0 ? [] : pendingTasks(projection);
      const stoppedTasks =
        candidates.length > 0 && projection.omittedCompletedRuns
          ? pendingTasks(yield* fullTurnRecords)
          : candidates;
      const stoppedPullRequestWatches = compactionMessageIds().has(run.userMessageId)
        ? []
        : pendingStoppedPullRequestWatches({
            providerThreadId: run.providerThreadId,
            runs: projection.runs,
            providerTurns: projection.providerTurns,
            attempts: projection.attempts,
            pullRequests: projection.thread.pullRequests,
            compactionMessageIds: compactionMessageIds(),
          });
      const turnContext = [
        !compactionMessageIds().has(run.userMessageId) &&
        previousTurnInterruptedOnFailure({ run, runs: projection.runs, providerTurns })
          ? SERVER_FAILURE_INTERRUPT_NOTE
          : "",
        restartCancelledWork.length === 0
          ? ""
          : restartCancelledBackgroundWorkNote(restartCancelledWork),
        stoppedTasks.length === 0 ? "" : stoppedDelegatedTasksNote(stoppedTasks),
        stoppedPullRequestWatches.length === 0
          ? ""
          : stoppedPullRequestWatchesNote(stoppedPullRequestWatches),
        scheduledContext,
      ]
        .filter((part) => part !== "")
        .join("\n\n");
      const tokenCap = yield* handoffTokenCapConfig.pipe(
        Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
      );
      const handoffContextForThread = (loadedProviderThread: OrchestrationV2ProviderThread) => {
        const measuredContext = latestNativeContextUsage(projection, providerThread);
        const previousSelection =
          measuredContext?.modelSelection ??
          projection.runs.findLast(
            (source) =>
              source.ordinal < run.ordinal &&
              source.startedAt !== null &&
              source.providerThreadId === providerThread.id,
          )?.modelSelection;
        const sameSelection =
          previousSelection === undefined ||
          modelSelectionsEqual(previousSelection, run.modelSelection);
        const sameNativeThread =
          loadedProviderThread.nativeThreadRef?.nativeId ===
          providerThread.nativeThreadRef?.nativeId;
        const threadUsage = loadedProviderThread.contextUsage ?? providerThread.contextUsage;
        const previousUsage = measuredContext
          ? { ...threadUsage, ...measuredContext.usage }
          : threadUsage;
        const reuseTelemetry =
          sameSelection ||
          (previousSelection !== undefined &&
            session.canReuseContextUsage?.(previousSelection, run.modelSelection) === true);
        const knownModelWindow = session.getModelContextWindow?.(
          run.modelSelection,
          resolvedRuntimePolicy.cwd,
        );
        const handoffUsage = contextUsageForHandoff({
          sameNativeThread,
          sameSelection,
          reuseTelemetry,
          previousUsage,
          knownModelWindow,
        });
        const settledHandoffs = projection.contextHandoffs.filter(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId &&
            handoff.delivery?.status !== "pending",
        );
        const deliveredItemIds = new Set(
          settledHandoffs.flatMap((handoff) => handoff.delivery?.itemIds ?? []),
        );
        const coveredItemIds = new Set([
          ...deliveredItemIds,
          ...settledHandoffs.flatMap((handoff) => [
            ...(handoff.history?.omittedItemIds ?? []),
            ...(handoff.delivery?.omittedItemIds ?? []),
          ]),
        ]);
        const coveredRuns = settledHandoffs.flatMap(
          (handoff) => handoff.history?.omittedRuns ?? [],
        );
        const isCovered = (item: Pick<OrchestrationV2TurnItem, "id" | "runId" | "ordinal">) =>
          coveredItemIds.has(item.id) ||
          coveredRuns.some((run) => run.runId === item.runId && item.ordinal <= run.throughOrdinal);
        const droppedAttemptIds = new Set(
          projection.providerTurns
            .filter((turn) => !isDeliveredProviderTurn(turn))
            .map((turn) => turn.runAttemptId),
        );
        const acceptedAttempts = projection.attempts.filter(
          (source) =>
            source.providerThreadId === providerThread.id && deliveredAttemptIds.has(source.id),
        );
        // Without telemetry a handoff's budget includes every native input accepted since /compact.
        const nativeContextEstimate = Effect.fnUntraced(function* (
          budgetProviderThread: OrchestrationV2ProviderThread,
          compactedBy: OrchestrationV2Run | undefined,
        ) {
          if (!sameNativeThread) return 0;
          if (compactedBy !== undefined) {
            // The projection always holds the last completed run, so it shows whether any ran since.
            const ranSince = new Set(
              projection.runs
                .filter((source) => runRanAfter(source, compactedBy))
                .map((source) => source.id),
            );
            if (
              !acceptedAttempts.some(
                (source) => source.runId !== run.id && ranSince.has(source.runId),
              ) &&
              !settledHandoffs.some((handoff) =>
                ranSince.has(handoff.delivery?.runId ?? handoff.targetRunId),
              )
            )
              return 0;
          }
          const records = yield* fullTurnRecords;
          const delivered = new Set(
            records.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
          );
          const compactedRunIds = new Set(
            compactedBy === undefined
              ? []
              : records.runs
                  .filter((source) => !runRanAfter(source, compactedBy))
                  .map((source) => source.id),
          );
          const accepted = records.attempts.filter(
            (source) =>
              source.providerThreadId === providerThread.id &&
              delivered.has(source.id) &&
              !compactedRunIds.has(source.runId),
          );
          const nativeHandoffItemIds =
            compactedBy === undefined
              ? deliveredItemIds
              : new Set(
                  settledHandoffs
                    .filter(
                      (handoff) =>
                        !compactedRunIds.has(handoff.delivery?.runId ?? handoff.targetRunId),
                    )
                    .flatMap((handoff) => handoff.delivery?.itemIds ?? []),
                );
          const nativeInputRunIds = new Set(
            accepted
              .filter(
                (source) =>
                  source.nativeThreadId !== undefined &&
                  source.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId,
              )
              .map((source) => source.runId),
          );
          const legacyInputRunIds = new Set(
            accepted
              .filter((source) => source.nativeThreadId === undefined)
              .map((source) => source.runId),
          );
          const legacyRecoveredRunIds = new Set(
            records.runs
              .filter(
                (source) =>
                  source.providerThreadId === providerThread.id &&
                  settledHandoffs.some(
                    (handoff) =>
                      handoff.strategy === "full_thread_summary" &&
                      handoff.fromProviderThreadIds.includes(providerThread.id) &&
                      source.ordinal >= handoff.coveredRunOrdinals.from &&
                      source.ordinal <= handoff.coveredRunOrdinals.to,
                  ),
              )
              .map((source) => source.id),
          );
          const rolledBackRunIds = new Set(
            records.runs
              .filter((source) => source.status === "rolled_back")
              .map((source) => source.id),
          );
          return yield* projectionStore.sumTurnStartHistory(
            input.threadId,
            (item) => {
              const acceptedNatively =
                item.providerThreadId === providerThread.id &&
                item.runId !== null &&
                (nativeInputRunIds.has(item.runId) ||
                  (legacyInputRunIds.has(item.runId) &&
                    !isCovered(item) &&
                    !legacyRecoveredRunIds.has(item.runId) &&
                    !rolledBackRunIds.has(item.runId)));
              if (
                item.runId === run.id ||
                (!acceptedNatively && !nativeHandoffItemIds.has(item.id))
              )
                return 0;
              const historical = historicalMessage(item);
              const nativeAttachments =
                item.type === "user_message" && acceptedNatively
                  ? attachmentTokenAllowance(item.attachments)
                  : 0;
              return (
                (historical === null ? 0 : estimateTextTokens(historical.text)) + nativeAttachments
              );
            },
            handoffWindow({ providerThread: budgetProviderThread, modelContextWindow }),
          );
        });
        const modelContextWindow =
          knownModelWindow ??
          (handoffUsage !== null || reuseTelemetry ? previousUsage?.maxTokens : undefined);
        const missedRuns = projection.runs.filter(
          (source) =>
            source.ordinal < run.ordinal &&
            source.id !== resumeSource?.id &&
            source.providerThreadId === providerThread.id &&
            (source.status === "failed" ||
              source.status === "interrupted" ||
              (source.status === "cancelled" && droppedAttemptIds.has(source.activeAttemptId))) &&
            !deliveredAttemptIds.has(source.activeAttemptId),
        );
        const missedRunIds = new Set(missedRuns.map((source) => source.id));
        // Jones: the budget after a native compaction reports this usage; zero
        // occupancy bounds what compaction could reclaim.
        // Adapters that report usage on the provider thread reset it there when they compact.
        const compactedBy =
          handoffUsage === null || measuredContext === undefined
            ? undefined
            : compactionSinceUsage(projection, providerThread.id, measuredContext.reportedAt);
        const budgetProviderThread = {
          ...loadedProviderThread,
          contextUsage: compactedBy === undefined ? handoffUsage : null,
        };
        const budgetAfter = (
          contextUsage: NonNullable<OrchestrationV2ProviderThread["contextUsage"]>,
        ) =>
          handoffBudget({
            tokenCap,
            modelContextWindow,
            userText: turnContext === "" ? userText : `${turnContext}\n\n${userText}`,
            attachments: providerMessage.attachments,
            providerThread: { ...budgetProviderThread, contextUsage },
            nativeContextEstimate: 0,
          });
        return {
          budgetAfter,
          reclaimableBudget:
            budgetProviderThread.contextUsage === null ||
            budgetProviderThread.contextUsage === undefined
              ? undefined
              : budgetAfter({ ...budgetProviderThread.contextUsage, usedTokens: 0 }),
          sameNativeThread,
          handoffUsage,
          deliveredItemIds,
          isCovered,
          acceptedAttempts,
          droppedAttemptIds,
          missedRuns,
          missedRunIds,
          budget: Effect.gen(function* () {
            return handoffBudget({
              tokenCap,
              modelContextWindow,
              userText: turnContext === "" ? userText : `${turnContext}\n\n${userText}`,
              attachments: promptAttachments,
              providerThread: budgetProviderThread,
              nativeContextEstimate:
                budgetProviderThread.contextUsage?.usedTokens === undefined
                  ? yield* nativeContextEstimate(budgetProviderThread, compactedBy)
                  : 0,
            });
          }),
        };
      };
      const prepareRetryHandoff = Effect.fn("ProviderTurnStartService.prepareRetryHandoff")(
        function* (context: ReturnType<typeof handoffContextForThread>) {
          const { missedRunIds, isCovered, acceptedAttempts } = context;
          const history =
            missedRunIds.size === 0
              ? []
              : (yield* projectionStore.getProviderSwitchHistory(input.threadId, [
                  ...missedRunIds,
                ])).flatMap((item) => ("skipped" in item ? [] : [item]));
          // Stop can commit without a turn receipt after Codex has saved the input.
          // Rejoining the same native conversation is not evidence that input was dropped.
          const uncertainStoppedRuns = codexUnconfirmedStoppedRuns({
            history: history.filter((item) => "type" in item),
            runs: context.missedRuns,
            attempts: projection.attempts,
            droppedAttemptIds: context.droppedAttemptIds,
            nativeThreadId:
              session.driver === "codex" && context.sameNativeThread
                ? providerThread.nativeThreadRef?.nativeId
                : undefined,
          });
          const missedRuns = context.missedRuns.filter((run) => !uncertainStoppedRuns.has(run.id));
          const missedHistory = history.filter(
            (item) => item.runId !== null && !uncertainStoppedRuns.has(item.runId),
          );
          const missedItems = missedHistory.filter(
            (item) => !isCovered(item) && ("unread" in item || historicalMessage(item) !== null),
          );
          // The resume fallback summary already covers every earlier run in order. A
          // retry copy after it would rank older missed requests as the newest history.
          // A reused rewound handoff ends at the failed predecessor, so later runs still need it.
          const handoffs =
            missedItems.length === 0 || (resumeFellBack && rewoundHandoff === undefined)
              ? []
              : [
                  yield* contextHandoffService.prepareProviderHandoff({
                    threadId: projection.thread.id,
                    targetRunId: run.id,
                    transferId: null,
                    fromProviderThreadIds: [providerThread.id],
                    toProviderThreadId: providerThread.id,
                    fromProviderInstanceId: run.providerInstanceId,
                    toProviderInstanceId: run.providerInstanceId,
                    coveredRunOrdinals: {
                      from: missedRuns[0]!.ordinal,
                      to: missedRuns.at(-1)!.ordinal,
                    },
                    strategy: "delta_since_target_last_seen",
                    items: historyWithPromptReference(missedItems),
                    runs: projection.runs,
                    createdAt: yield* DateTime.now,
                  }),
                ];
          // History delivery (inline or injected) is text only, so missed images ride on prompts
          // until a later run's is accepted. Slash command starts carry none. A missed run's
          // own accepted attempt predates its unsent steering input, so it does not count.
          const runsById = new Map(projection.runs.map((source) => [source.id, source]));
          let lastPromptOrdinal = 0;
          for (const attempt of acceptedAttempts) {
            if (missedRunIds.has(attempt.runId)) continue;
            const source = runsById.get(attempt.runId);
            if (source === undefined) continue;
            if (commandMessageIds.has(source.userMessageId)) continue;
            lastPromptOrdinal = Math.max(lastPromptOrdinal, source.ordinal);
          }
          const attachments = missedHistory.flatMap((item) =>
            "type" in item &&
            item.type === "user_message" &&
            item.runId !== null &&
            (runsById.get(item.runId)?.ordinal ?? 0) > lastPromptOrdinal
              ? item.attachments
              : [],
          );
          return { handoffs, attachments };
        },
      );
      const handoffRuns = yield* Effect.cached(
        projection.omittedCompletedRuns
          ? projectionStore
              .getThreadRecords(threadId, ["runs"])
              .pipe(Effect.map((records) => records.runs))
          : Effect.succeed(projection.runs),
      );
      const prepareRecoveryHandoff = Effect.fn("ProviderTurnStartService.prepareRecoveryHandoff")(
        function* () {
          const runs = yield* handoffRuns;
          const { turnItems: prompts } = yield* projectionStore.getThreadRecords(
            input.threadId,
            ["turnItems"],
            { turnItemTypes: ["user_message"] },
          );
          const boundary = contextBoundaryOrdinal({ runs, turnItems: prompts });
          const from = Math.max(1, boundary);
          // One kept-run predicate feeds both the stored range and the item filter below, so
          // coverage cannot claim a run the filter excludes. Seeding at `from` preserves
          // `to >= from` when no kept run exists.
          const isIncludedRun = (source: OrchestrationV2Run) =>
            source.ordinal >= boundary &&
            source.ordinal < run.ordinal &&
            source.status !== "rolled_back";
          const includedRunIds = new Set<OrchestrationV2Run["id"]>();
          let to = from;
          for (const source of runs) {
            if (!isIncludedRun(source)) continue;
            includedRunIds.add(source.id);
            to = Math.max(to, source.ordinal);
          }
          const items = [
            ...(boundary === 0
              ? yield* ContextHandoffService.readInheritedHandoffItems(
                  projectionStore,
                  projection.thread,
                )
              : []),
            ...historyWithPromptReference(
              (yield* projectionStore.getProviderSwitchHistory(input.threadId, [
                ...includedRunIds,
                ...(boundary === 0 ? [null] : []),
              ])).flatMap((item) => ("skipped" in item ? [] : [item])),
            ),
          ];
          // Rolling back every earlier run (editing the only message) leaves nothing to carry
          // over: the fresh session needs no summary, and an empty one shows as a handoff.
          if (items.length === 0) return undefined;
          const transferId = yield* idAllocator.allocate.contextTransfer({
            sourceThreadId: projection.thread.id,
            targetThreadId: projection.thread.id,
            type: "provider_resume_fallback",
          });
          const createdAt = yield* DateTime.now;
          const handoff = yield* contextHandoffService.prepareProviderHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId,
            fromProviderThreadIds: [providerThread.id],
            toProviderThreadId: providerThread.id,
            fromProviderInstanceId: providerThread.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
            coveredRunOrdinals: { from, to },
            strategy: "full_thread_summary",
            runs,
            items,
            createdAt,
          });
          return { handoff, transferId, createdAt };
        },
      );
      const recoveryHandoff = yield* Effect.cached(prepareRecoveryHandoff());
      const withRecoveryHandoff = (handoff: OrchestrationV2ContextHandoff | undefined) => {
        if (handoff === undefined || handoff === rewoundHandoff) return effectiveHandoffs;
        // Delivery ranks later handoffs as newer history. Pending handoffs from
        // earlier runs predate this summary; handoffs for this run (provider-switch
        // delta, merge-back) are newer and must stay last.
        return [
          ...effectiveHandoffs.filter((candidate) => candidate.targetRunId !== run.id),
          handoff,
          ...effectiveHandoffs.filter((candidate) => candidate.targetRunId === run.id),
        ];
      };
      let resumedRetryHandoff: Effect.Success<ReturnType<typeof prepareRetryHandoff>> | undefined;
      let resumedHandoffContext: ReturnType<typeof handoffContextForThread> | undefined;
      let portableForkFallback: OrchestrationV2ContextHandoff | undefined;
      let validatedFreshFork = false;

      let portableForkEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [];
      let recoveryTurnItem: OrchestrationV2TurnItem | undefined;
      // The summary handoff, its transfer and the item showing it, for a turn moved to a fresh session.
      const recoveryRecords = Effect.fn("ProviderTurnStartService.recoveryRecords")(function* () {
        if (rewoundHandoff !== undefined)
          return { handoff: rewoundHandoff, turnItem: undefined, events: [] };
        const recovery = yield* recoveryHandoff;
        if (recovery === undefined) return { handoff: undefined, turnItem: undefined, events: [] };
        const { handoff, transferId, createdAt } = recovery;
        // A session no prompt reached has nothing to recover; its stopped messages still go along.
        const hadConversation =
          providerThread.forkedFrom !== null ||
          projection.thread.historyOrigin === "v1_import" ||
          (yield* fullTurnRecords).providerTurns.some(deliveredHere);
        const previousRun = projection.runs.findLast(
          (candidate) =>
            candidate.providerThreadId === providerThread.id &&
            candidate.ordinal < run.ordinal &&
            candidate.startedAt !== null,
        );
        // Stable per run so a retried start reuses the reserved run-start position.
        const handoffTurnItemId = idAllocator.derive.runSignalTurnItem({
          runId,
          signal: "resume-fallback-handoff",
        });
        const handoffTurnItem: OrchestrationV2TurnItem = {
          id: handoffTurnItemId,
          threadId: projection.thread.id,
          runId,
          nodeId: rootNode.id,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          // The summary is delivered ahead of this run's own handoffs and message.
          ordinal: yield* turnItemPositions.allocate({
            threadId: projection.thread.id,
            turnItemId: handoffTurnItemId,
            runId,
            runOrdinal: run.ordinal,
            placement: "run_start",
          }),
          status: "completed",
          title: "Recovered context",
          startedAt: createdAt,
          completedAt: createdAt,
          updatedAt: createdAt,
          type: "handoff",
          contextHandoffId: handoff.id,
          fromProviderThreadIds: handoff.fromProviderThreadIds,
          toProviderThreadId: handoff.toProviderThreadId,
          fromProviderInstanceIds: [providerThread.providerInstanceId],
          toProviderInstanceId: run.providerInstanceId,
          fromModelSelections: previousRun === undefined ? [] : [previousRun.modelSelection],
          toModel: run.modelSelection.model,
          strategy: handoff.strategy,
          summary: handoff.summaryText,
        };
        const events: Array<OrchestrationV2DomainEvent> = [
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "context-handoff.updated",
            threadId: projection.thread.id,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: createdAt,
            payload: handoff,
          },
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "context-transfer.updated",
            threadId: projection.thread.id,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: createdAt,
            payload: {
              id: transferId,
              type: "provider_handoff",
              sourceThreadId: projection.thread.id,
              targetThreadId: projection.thread.id,
              sourcePoint: { threadId: projection.thread.id },
              basePoint: null,
              sourceProviderInstanceId: providerThread.providerInstanceId,
              targetProviderInstanceId: run.providerInstanceId,
              targetRunId: run.id,
              status: "resolved_portable",
              resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
              createdBy: "system",
              error: null,
              createdAt,
              updatedAt: createdAt,
              consumedAt: null,
            },
          },
        ];
        return { handoff, turnItem: hadConversation ? handoffTurnItem : undefined, events };
      });
      // A fresh session would orphan background work still running on the native thread.
      const hasPendingWork = (thread: OrchestrationV2ProviderThread) =>
        session.hasPendingBackgroundWorkForThread?.(thread, { includeSubagents: true }) ??
        session.hasPendingBackgroundWork ??
        Effect.succeed(false);
      const loadProviderThread = Effect.gen(function* () {
        yield* revalidatePreparedCheckout();
        if (nativeForkTransfer !== undefined) {
          const sourceRunId = nativeForkTransfer.sourcePoint.runId;
          const sourceProjection = yield* projectionStore.getThreadRecords(
            nativeForkTransfer.sourceThreadId,
            ["runs", "providerThreads", "attempts", "providerTurns"],
            sourceRunId === undefined
              ? { runIds: [], providerThreadIds: [], attemptIds: [], providerTurnIds: [] }
              : { forkSource: { point: { type: "run", runId: sourceRunId }, withLaterWork: true } },
          );
          const sourceRun = sourceProjection.runs.find((candidate) => candidate.id === sourceRunId);
          const sourceProviderThread = sourceProjection.providerThreads.find(
            (candidate) => candidate.id === sourceRun?.providerThreadId,
          );
          const sourceAttempt = sourceProjection.attempts.find(
            (candidate) => candidate.id === sourceRun?.activeAttemptId,
          );
          const sourceProviderTurn =
            latestProviderTurnForAttempt(sourceProjection.providerTurns, sourceAttempt?.id) ??
            sourceProjection.providerTurns.find(
              (candidate) => candidate.id === sourceAttempt?.providerTurnId,
            );
          if (sourceRun === undefined || sourceProviderThread === undefined) {
            return yield* new ProviderTurnStartError({
              runId,
              cause: `Native fork transfer ${nativeForkTransfer.id} has no source provider execution.`,
            });
          }
          const validateForkLoad = Effect.fn("ProviderTurnStartService.validateForkLoad")(
            function* (loaded: OrchestrationV2ProviderThread, portable: boolean) {
              const generation = loaded.runtimeIdentity?.runtimeGeneration;
              if (
                session.driver !== "claudeAgent" &&
                session.driver !== "opencode" &&
                generation === undefined
              )
                return;
              if (
                requiredNativeSession !== undefined ||
                capturedAdmission.nativeCreationGuard !== undefined ||
                !ProviderAdapter.matchesForkDestination(
                  loaded,
                  providerThread,
                  sourceProviderThread,
                  portable
                    ? null
                    : {
                        providerThreadId: sourceProviderThread.id,
                        providerTurnId: sourceProviderTurn?.id,
                      },
                )
              )
                return yield* new ProviderAdapter.ProviderRuntimeBindingError({
                  driver: session.driver,
                  detail: "The native load did not return the admitted fork destination.",
                });
              if (generation !== undefined) {
                const binding = ProviderAdapter.runtimeBinding(loaded, generation);
                yield* assertAdmission(loaded);
                const rows = yield* projectionStore.getThreadRecords(input.threadId, [
                  "providerThreads",
                ]);
                const current = rows.providerThreads.find((row) => row.id === providerThread.id);
                const persisted =
                  current?.runtimeIdentity?.runtimeGeneration === generation
                    ? ProviderAdapter.runtimeBinding(current, generation)
                    : undefined;
                if (
                  binding === undefined ||
                  persisted === undefined ||
                  !equivalentAdmissionBinding(binding, persisted)
                )
                  return yield* admissionError(
                    "The fork result does not match its published runtime binding.",
                  );
                return;
              }
              validatedFreshFork = true;
            },
          );
          // The source may have started a turn after dispatch planned this fork.
          const sourceBusy = sourceProjection.runs.some(
            (candidate) => candidate.ordinal > sourceRun.ordinal && isActiveRun(candidate),
          );
          let nativeForkFailure: string | undefined;
          if (
            nativeFork.isFor(session) ||
            ((sourceRun.status === "completed" || sourceRun.status === "waiting") &&
              (!sourceBusy ||
                canForkBusySourceNatively(
                  session.providerSession.capabilities,
                  sourceProviderTurn?.nativeTurnRef != null,
                )))
          ) {
            const sourceMessage = (yield* projectionStore.getThreadRecords(
              nativeForkTransfer.sourceThreadId,
              ["messages"],
              { messageIds: [sourceRun.userMessageId] },
            )).messages.find((message) => message.id === sourceRun.userMessageId);
            const settledFork = yield* nativeFork.run(
              session,
              {
                providerSessionId,
                providerThreadId: providerThread.id,
                runOrdinal: run.ordinal,
              },
              session
                .forkThread({
                  sourceProviderThread,
                  sourceRunHasAssistantMessage: projectionStore
                    .getThreadRecords(nativeForkTransfer.sourceThreadId, ["messages"], {
                      messageRunIds: [sourceRun.id],
                      messageRoles: ["assistant"],
                      recentMessageLimit: 1,
                    })
                    .pipe(
                      Effect.map(({ messages }) => messages.length > 0),
                      Effect.orElseSucceed(() => true),
                    ),
                  sourceProviderTurns: sourceProjection.providerTurns,
                  targetThreadId: projection.thread.id,
                  targetProviderThread: providerThread,
                  modelSelection: run.modelSelection,
                  runtimePolicy: resolvedRuntimePolicy,
                  ...(sourceProviderTurn === undefined
                    ? {}
                    : { providerTurnId: sourceProviderTurn.id }),
                  ...(sourceMessage === undefined ? {} : { message: sourceMessage }),
                })
                .pipe(
                  Effect.provideService(ProviderSessionManager.CurrentForkRecording, {
                    runId,
                    attemptId: attempt.id,
                    transferId: nativeForkTransfer.id,
                    retain: (complete) => {
                      nativeFork.acknowledge = complete;
                    },
                  }),
                ),
            );
            if (Option.isNone(settledFork)) return NATIVE_FORK_PENDING;
            const forked = settledFork.value;
            if (forked._tag === "Success") {
              yield* validateForkLoad(forked.success, false);
              return forked.success;
            }
            if (!ProviderAdapter.isUnappliedSourceFork(forked.failure, sourceProviderThread)) {
              // An uncertain native fork stays fenced; a worker retry cannot
              // start another fork or fall back to a different destination.
              if (terminalStartFailure(forked.failure)) return yield* forked.failure;
              yield* settleStartFailure({
                signal: "provider-thread-load-failure",
                title: "Provider turn failed to start",
                error: forked.failure,
              });
              return undefined;
            }
            if (input.willRetry === true) return yield* forked.failure;
            if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
            // Retries are spent (e.g. the source's native session is gone): start fresh with portable history.
            yield* Effect.logWarning("Starting a native fork in a fresh native session", {
              driver: session.driver,
              providerThreadId: providerThread.id,
              sourceProviderThreadId: sourceProviderThread.id,
              runId,
              errorTag: forked.failure._tag,
            });
            nativeForkFailure = makeProviderFailure({
              cause: forked.failure,
              message: startFailureMessage(forked.failure),
              class: "provider_error",
            }).message;
          }
          const nativeForkFailed = nativeForkFailure !== undefined;
          const history = yield* ContextHandoffService.readForkHistoryItems(
            projectionStore,
            sourceRun,
            projection.thread,
          );
          const createdAt = yield* DateTime.now;
          const handoff = yield* contextHandoffService.prepareProviderHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId: nativeForkTransfer.id,
            fromProviderThreadIds: [sourceProviderThread.id],
            toProviderThreadId: providerThread.id,
            fromProviderInstanceId: sourceRun.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
            coveredRunOrdinals: ContextHandoffService.visibleDeltaRunOrdinals(
              history,
              history.items,
            ),
            strategy: "full_thread_summary",
            items: history.items,
            runs: history.runs,
            createdAt,
          });
          const needsFreshDestination = nativeForkFailed || session.driver === "claudeAgent";
          const loaded = yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: needsFreshDestination
                ? { ...providerThread, nativeThreadRef: null, forkedFrom: null }
                : { ...providerThread, forkedFrom: null },
              // Claude portable forks and confirmed missing sources need a fresh native conversation.
              ...(needsFreshDestination ? { forceNewNativeThread: true } : {}),
            }),
          );
          if (loaded === undefined) return undefined;
          yield* validateForkLoad(loaded, true);
          portableForkFallback = handoff;
          effectiveHandoffs = [handoff, ...effectiveHandoffs];
          portableForkEvents = [
            {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "context-handoff.updated",
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: createdAt,
              payload: handoff,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
              type: "context-transfer.updated",
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: createdAt,
              payload: {
                ...nativeForkTransfer,
                targetProviderInstanceId: run.providerInstanceId,
                status: "resolved_portable",
                resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
                error: null,
                updatedAt: createdAt,
              },
            },
            ...(nativeForkFailure === undefined
              ? []
              : [
                  {
                    id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                    type: "turn-item.updated" as const,
                    threadId: projection.thread.id,
                    runId: run.id,
                    providerInstanceId: run.providerInstanceId,
                    occurredAt: createdAt,
                    payload: {
                      id: idAllocator.derive.runSignalTurnItem({
                        runId,
                        signal: "native-fork-fallback",
                      }),
                      threadId: projection.thread.id,
                      runId,
                      nodeId: rootNode.id,
                      providerThreadId: providerThread.id,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal:
                        Math.max(
                          0,
                          ...projection.turnItems
                            .filter((item) => item.runId === runId)
                            .map((item) => item.ordinal),
                        ) + 1,
                      status: "completed" as const,
                      title: "Native fork failed",
                      startedAt: createdAt,
                      completedAt: createdAt,
                      updatedAt: createdAt,
                      type: "system_notice" as const,
                      message: `Could not fork the source conversation natively (${nativeForkFailure}). Started a fresh session with its history.`,
                    },
                  },
                ]),
          ];
          return loaded;
        }
        if (providerThread.nativeThreadRef === null) {
          if (
            keepWarm ||
            preserveNativeConversation ||
            // Jones: nothing was sent, so a missing native conversation loses nothing.
            (manualResume && resumeDisposition !== "unsent") ||
            guarded ||
            continuityRequired
          ) {
            return yield* loadFromProvider(
              Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: providerThread.id,
                  runId,
                  cause:
                    "The required native conversation is unavailable; a new conversation cannot replace it.",
                }),
              ),
            );
          }
          // Pass the stored provider row for adoption; adapter-minted duplicates make activeProviderThreadId flap.
          const loaded = yield* loadFromProvider(
            session.ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: providerThread,
            }),
          );
          if (loaded === undefined) return undefined;
          // Non-truncating providers clear nativeThreadRef on rollback; replay kept turns into the fresh session.
          const nativeSessionLacksKeptTurns =
            rewoundHandoff === undefined &&
            !session.providerSession.capabilities.checkpointing.providerCanRollbackConversation &&
            nativeSessionMissesKeptTurns(projection, loaded, run);
          if (nativeSessionLacksKeptTurns) {
            const {
              handoff,
              turnItem: handoffTurnItem,
              events: recoveryEventList,
            } = yield* recoveryRecords();
            const recoveryWrite = yield* eventSink.writeIfRunCurrent({
              threadId: projection.thread.id,
              runId: run.id,
              activeAttemptId: attempt.id,
              expectedStatus: "starting",
              events: recoveryEventList,
            });
            if (!recoveryWrite.committed) return undefined;
            effectiveHandoffs = withRecoveryHandoff(handoff);
            resumeFellBack = true;
            recoveryTurnItem = handoffTurnItem;
          }
          return loaded;
        }
        const uncertainDelivery = projection.contextHandoffs.some(
          (handoff) =>
            handoff.toProviderThreadId === providerThread.id &&
            handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
            handoff.delivery?.status === "pending",
        );
        const readRejectedHistory = Effect.gen(function* () {
          if (session.driver !== "codex") return false;
          const previous = projection.runs.findLast(
            (source) =>
              source.providerThreadId === providerThread.id &&
              source.ordinal < run.ordinal &&
              source.activeAttemptId !== null &&
              deliveredAttemptIds.has(source.activeAttemptId),
          );
          if (
            previous === undefined ||
            (previous.status !== "failed" &&
              previous.status !== "interrupted" &&
              previous.status !== "cancelled")
          )
            return false;
          const previousAttempt = projection.attempts.find(
            (source) => source.id === previous.activeAttemptId,
          );
          if (previousAttempt === undefined) return false;
          if (previousAttempt.nativeThreadId !== undefined) {
            if (previousAttempt.nativeThreadId !== providerThread.nativeThreadRef?.nativeId)
              return false;
          } else if (
            projection.contextHandoffs.some(
              (handoff) =>
                handoff.toProviderThreadId === providerThread.id &&
                handoff.strategy === "full_thread_summary" &&
                handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
                handoff.coveredRunOrdinals.to >= previous.ordinal,
            )
          )
            return false;
          // The native resume RPC can succeed while persisted input still rejects every turn.
          return (yield* projectionStore.getNodeErrorItems(
            input.threadId,
            previous.id,
            previous.rootNodeId,
          )).some(
            (item) =>
              item.failure.code === "invalid_encrypted_content" ||
              classifyCodexManagedError(item.failure.message)?.code ===
                "invalid_encrypted_content" ||
              isCodexRejectedAudioInput(item.failure),
          );
        });
        const rejectedHistory = yield* readRejectedHistory;
        const failForPendingWork = loadFromProvider(
          Effect.fail(
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: session.driver,
              threadId: projection.thread.id,
              providerThreadId: providerThread.id,
              runId,
              cause: new ContextHandoffBackgroundWorkError(),
            }),
          ),
        );
        if (rejectedHistory && (yield* hasPendingWork(providerThread))) {
          return yield* failForPendingWork;
        }
        // A provider that cannot truncate rolls back into a fresh native session holding none of the kept turns.
        const nativeSessionLacksKeptTurns =
          rewoundHandoff === undefined &&
          !session.providerSession.capabilities.checkpointing.providerCanRollbackConversation &&
          nativeSessionMissesKeptTurns(projection, providerThread, run);
        // Dispatch prepares no import handoff for a session import: its history is in the native session.
        const importedNativeSession =
          projection.thread.historyOrigin === "v1_import" &&
          !hasDeliveredTurn &&
          !projection.contextHandoffs.some(
            (handoff) =>
              handoff.toProviderThreadId === providerThread.id &&
              handoff.strategy === "manual_context",
          );
        // The rollback already opened that fresh session; until something reaches it, it can take the recovery handoff.
        const nativeSessionUnprompted =
          nativeSessionLacksKeptTurns &&
          !projection.attempts.some(
            (source) => source.nativeThreadId === providerThread.nativeThreadRef?.nativeId,
          ) &&
          !projection.contextHandoffs.some(
            (handoff) =>
              handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId,
          );
        // The failed start that this run retries can leave the thread loaded, and then no load
        // tells the provider which run its restart load is for.
        if (
          run.restartContinuationOfRunId !== undefined &&
          session.retryRestartLoad !== undefined
        ) {
          yield* session.retryRestartLoad({
            providerThread,
            runId: run.restartContinuationOfRunId,
            retryRunId: run.id,
          });
        }
        const resumed = yield* Effect.result(
          uncertainDelivery ||
            (nativeSessionLacksKeptTurns && !nativeSessionUnprompted) ||
            rejectedHistory
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: providerThread.id,
                  runId,
                  cause: uncertainDelivery
                    ? session.driver === "codex"
                      ? new ContextHandoffDeliveryUncertainError()
                      : "Uncertain native history injection"
                    : nativeSessionLacksKeptTurns
                      ? "Native session holds none of the kept conversation"
                      : "Rejected native history",
                }),
              )
            : session.resumeThread({
                providerThread,
                threadId: projection.thread.id,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                importedNativeSession,
                ...(run.restartContinuationOfRunId === undefined
                  ? {}
                  : { restartContinuationRunId: run.id }),
              }),
        );
        if (resumed._tag === "Success" && nativeSessionLacksKeptTurns) {
          const {
            handoff,
            turnItem: handoffTurnItem,
            events: recoveryEventList,
          } = yield* recoveryRecords();
          const recoveryWrite = yield* eventSink.writeIfRunCurrent({
            threadId: projection.thread.id,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: recoveryEventList,
          });
          if (!recoveryWrite.committed) return undefined;
          effectiveHandoffs = withRecoveryHandoff(handoff);
          resumeFellBack = true;
          recoveryTurnItem = handoffTurnItem;
          return resumed.success;
        }
        if (resumed._tag === "Success") {
          if (
            (preserveNativeConversation || manualResume || guarded || continuityRequired) &&
            (resumed.success.nativeThreadRef?.nativeId !==
              providerThread.nativeThreadRef.nativeId ||
              resumed.success.nativeThreadRef?.driver !== providerThread.nativeThreadRef.driver)
          ) {
            return yield* loadFromProvider(
              Effect.fail(
                new ProviderAdapter.ProviderRuntimeBindingError({
                  driver: session.driver,
                  detail: "The loaded native conversation differs from the required conversation",
                }),
              ),
            );
          }
          const context = handoffContextForThread(resumed.success);
          context.budget = yield* Effect.cached(context.budget);
          resumedHandoffContext = context;
          resumedRetryHandoff = yield* prepareRetryHandoff(context);
          const fits = yield* deliverContextHandoffs({
            handoffs: [...handoffs, ...resumedRetryHandoff.handoffs],
            providerThread: { ...resumed.success, id: providerThread.id },
            budget: context.budget,
            deferInline: slashCommand,
            alreadyDeliveredItemIds: context.deliveredItemIds,
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          if (fits) return resumed.success;
          // Jones: a compaction-capable provider keeps its admitted native
          // conversation; dispatch compacts once and sends the intact request.
          if (session.compactForContextHandoff !== undefined) return resumed.success;
          if (
            keepWarm ||
            preserveNativeConversation ||
            manualResume ||
            guarded ||
            continuityRequired
          ) {
            return yield* loadFromProvider(
              Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: providerThread.id,
                  runId,
                  cause:
                    "The native conversation must be retained; its handoff exceeds the available budget.",
                }),
              ),
            );
          }
          const freshThread = { ...resumed.success, nativeThreadRef: null };
          const freshContext = handoffContextForThread(freshThread);
          const handoff = rewoundHandoff ?? (yield* recoveryHandoff)?.handoff;
          const fitsFresh = yield* deliverContextHandoffs({
            handoffs: withRecoveryHandoff(handoff),
            providerThread: freshThread,
            budget: freshContext.budget,
            alreadyDeliveredItemIds: freshContext.deliveredItemIds,
            persist: () => Effect.void,
          }).pipe(
            Effect.as(true),
            Effect.catchTags({ ContextHandoffBudgetError: () => Effect.succeed(false) }),
          );
          if (!fitsFresh) return resumed.success;
          if (yield* hasPendingWork(resumed.success)) return yield* failForPendingWork;
        }
        // Native identity requirements and inconclusive resume failures hold
        // the original binding. Only positive evidence allows replacement.
        if (
          keepWarm ||
          preserveNativeConversation ||
          manualResume ||
          guarded ||
          goalCommand ||
          capturedAdmission.nativeCreationGuard !== undefined ||
          continuityRequired ||
          (resumed._tag === "Failure" &&
            !uncertainDelivery &&
            !nativeSessionLacksKeptTurns &&
            !rejectedHistory &&
            !ProviderAdapter.isUnappliedSourceResume(resumed.failure, providerThread))
        ) {
          return yield* loadFromProvider(
            Effect.fail(
              resumed._tag === "Failure"
                ? resumed.failure
                : new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: session.driver,
                    threadId: projection.thread.id,
                    providerThreadId: providerThread.id,
                    runId,
                    cause: "Native conversation recovery cannot create a replacement conversation.",
                  }),
            ),
          );
        }
        resumedHandoffContext = undefined;
        resumedRetryHandoff = undefined;
        if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
        // Another client is still writing to the native thread, the provider may have resumed it
        // without answering, or it is an import with nothing to carry over. A fresh session would
        // split the conversation.
        if (
          resumed._tag === "Failure" &&
          (resumed.failure._tag === "ProviderAdapterThreadInUseError" ||
            requireExistingSession ||
            outcomeUnknown(resumed.failure))
        ) {
          return yield* loadFromProvider(Effect.fail(resumed.failure));
        }

        yield* Effect.logWarning("Recovering provider context in a fresh native session", {
          driver: session.driver,
          providerThreadId: providerThread.id,
          runId,
          reason: uncertainDelivery
            ? "uncertain_history_delivery"
            : nativeSessionLacksKeptTurns
              ? "native_session_lacks_kept_turns"
              : rejectedHistory
                ? "rejected_native_history"
                : resumed._tag === "Success"
                  ? "handoff_budget_exhausted"
                  : "resume_failed",
          errorTag: resumed._tag === "Failure" ? resumed.failure._tag : "ContextHandoffBudgetError",
        });
        // A successful resume may have published this turn's admitted successor.
        // Keep that generation when recording the abandoned native conversation.
        const abandonedThread = resumed._tag === "Success" ? resumed.success : providerThread;
        const previousNativeId =
          admittedSuccessors.get(providerThread.id)?.nativeThreadId ??
          abandonedThread.nativeThreadRef?.nativeId;
        // Until a replacement starts, a retry must not resume or prompt the abandoned native
        // session, even when opening the replacement fails (an initialize timeout).
        if (abandonedThread.status !== "error") {
          const abandonedAt = yield* DateTime.now;
          const abandoned = yield* writeWithStartClaim({
            threadId: projection.thread.id,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            runtimeIdentityBoundary: {
              expectedGeneration: abandonedThread.runtimeIdentity?.runtimeGeneration ?? null,
              expectedActiveProviderThreadId: abandonedThread.id,
              expectedProviderThreadIdentity: abandonedThread,
            },
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "provider-thread.updated",
                threadId: projection.thread.id,
                driver: session.driver,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: abandonedAt,
                payload: { ...abandonedThread, status: "error", updatedAt: abandonedAt },
              },
            ],
          });
          if (!abandoned.committed) return undefined;
        }
        yield* providerSessions.forgetLoadedProviderThread({
          providerSessionId: session.providerSessionId,
          threadId: projection.thread.id,
          providerThread: abandonedThread,
          modelSelection: run.modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
        });
        const replacement = yield* loadFromProvider(
          session
            .ensureThread({
              threadId: projection.thread.id,
              title: projection.thread.title,
              modelSelection: run.modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerSessionId,
              existingProviderThread: { ...abandonedThread, nativeThreadRef: null },
              // A fresh session that never loaded the broken history needs no replacement.
              ...(opensFreshSession && resumed._tag === "Failure"
                ? {}
                : { forceNewNativeThread: true }),
            })
            .pipe(
              Effect.provideService(
                StartAdmission.CurrentHandoffReplacement,
                previousNativeId == null
                  ? undefined
                  : {
                      runId,
                      attemptId: attempt.id,
                      providerThreadId: providerThread.id,
                      previousNativeId,
                      expectedStatus: "starting",
                    },
              ),
            ),
        );
        if (replacement === undefined) return undefined;
        if (
          replacement.nativeThreadRef?.nativeId != null &&
          replacement.nativeThreadRef.driver === abandonedThread.nativeThreadRef?.driver &&
          replacement.nativeThreadRef.nativeId === abandonedThread.nativeThreadRef?.nativeId
        ) {
          // Never retried. Forget the load first, or the next turn would skip resume and start on
          // the reused session without this error or the recovery handoff.
          yield* providerSessions.forgetLoadedProviderThread({
            providerSessionId: session.providerSessionId,
            threadId: projection.thread.id,
            providerThread: replacement,
            modelSelection: run.modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
          });
          yield* settleStartFailure({
            signal: "provider-thread-load-failure",
            title: "Provider turn failed to start",
            error: new ProviderAdapter.ProviderAdapterProtocolError({
              driver: session.driver,
              detail:
                "the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session",
            }),
          });
          return undefined;
        }
        const {
          handoff,
          turnItem: handoffTurnItem,
          events: recoveryEventList,
        } = yield* recoveryRecords();
        const replacementWrite = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          events: recoveryEventList,
        });
        if (!replacementWrite.committed) return undefined;
        effectiveHandoffs = withRecoveryHandoff(handoff);
        resumeFellBack = true;
        recoveryTurnItem = handoffTurnItem;
        return replacement;
      });
      const loadedProviderThread = yield* loadProviderThread;
      if (loadedProviderThread === undefined) return;
      if (loadedProviderThread === NATIVE_FORK_PENDING) {
        // The repeated start captures the same baseline; never let the two write at once.
        yield* baseline;
        return NATIVE_FORK_PENDING;
      }
      if (
        plannedWorkResume &&
        (loadedProviderThread.nativeThreadRef?.nativeId !==
          providerThread.nativeThreadRef?.nativeId ||
          loadedProviderThread.nativeThreadRef?.driver !== providerThread.nativeThreadRef?.driver)
      )
        return yield* admissionError(
          "Planned work cannot replace its original native conversation.",
        );
      if (
        requiredNativeSession !== undefined &&
        !loadedSessionMatches(requiredNativeSession, providerThread, loadedProviderThread)
      ) {
        yield* settleStartFailure({
          signal: "task-continuation-native-identity",
          title: "Delegated task continuation could not resume its original provider conversation",
          error: new ProviderTurnStartError({
            runId,
            cause:
              "The provider loaded a different native conversation for this task continuation.",
          }),
        });
        return;
      }
      if (!(yield* isCurrentAttemptInStatus("starting"))) {
        return;
      }
      // A compaction carries no inline history, so with a full summary still pending the native
      // session holds none of the conversation: compacting it would summarize nothing.
      if (
        session.injectHistory === undefined &&
        providerMessage.attachments.length === 0 &&
        providerMessage.text.trim().toLowerCase() === "/compact" &&
        (effectiveHandoffs.some(
          (handoff) =>
            handoff.strategy === "full_thread_summary" &&
            (providerThread.nativeThreadRef === null ||
              handoff.delivery?.nativeThreadId !== providerThread.nativeThreadRef.nativeId ||
              handoff.delivery.status === "pending"),
        ) ||
          (providerThread.nativeThreadRef === null &&
            !session.providerSession.capabilities.checkpointing.providerCanRollbackConversation &&
            nativeSessionMissesKeptTurns(projection, providerThread, run, {
              allowPendingFreshSession: true,
            })))
      ) {
        const now = yield* DateTime.now;
        yield* writeBeforeStart({
          run,
          rootNode,
          attempt,
          turnItems: projection.turnItems,
          signal: "empty-compaction",
          status: "failed",
          now,
          startedAt: now,
          providerInstanceId: run.providerInstanceId,
          itemProviderThreadId: providerThread.id,
          requireStartClaim: true,
          item: {
            type: "compaction",
            title: "Nothing to compact yet",
            driver: session.driver,
            summary:
              "This thread's earlier conversation reaches the agent with your next message. Send a message before compacting.",
          },
        });
        return;
      }
      const stoppedHistory = { runs: projection.runs, providerTurns };
      const latestCutTurn = unsettledStoppedProviderTurn(stoppedHistory, run, providerThread);
      const dropped: Array<NonNullable<typeof latestCutTurn>> = [];
      const kept = session.nativeTurnKept;
      if (
        kept !== undefined &&
        loadedProviderThread.id === providerThread.id &&
        loadedProviderThread.nativeThreadRef?.nativeId === providerThread.nativeThreadRef?.nativeId
      ) {
        for (
          let candidate = latestCutTurn;
          candidate !== undefined;
          candidate = unsettledStoppedProviderTurn(stoppedHistory, candidate.run, providerThread)
        ) {
          const nativeTurnId = candidate.nativeTurnId;
          const retained = yield* guardClaim(
            assertAdmission(loadedProviderThread).pipe(
              Effect.andThen(kept({ providerThread: loadedProviderThread, nativeTurnId })),
            ),
          );
          if (retained !== false) break;
          dropped.push(candidate);
        }
      }
      const droppedTurns = dropped;
      const earliestCutTurn = dropped.at(-1);
      if (earliestCutTurn !== undefined) {
        // Recover only prompts confirmed dropped from this exact conversation.
        yield* assertAdmission(loadedProviderThread);
        const occurredAt = yield* DateTime.now;
        const allocateEventId = () =>
          idAllocator.allocate.event({ threadId: projection.thread.id });
        // Its attempt starts before it delivers anything, so later inline deliveries are its own,
        // including handoffs carried from an earlier run that they still target.
        const cutStartedAt =
          projection.attempts.find(
            (candidate) => candidate.id === earliestCutTurn.run.activeAttemptId,
          )?.startedAt ?? earliestCutTurn.run.startedAt;
        const { restored: restoredNotes, missing: missingWork } = restoreDroppedRestartNotes({
          run,
          runs: projection.runs,
          droppedRunIds: new Set(droppedTurns.map((dropped) => dropped.run.id)),
          providerTurns: projection.providerTurns,
          attempts: projection.attempts,
        });
        // A steer or compaction replaces the server's message with one whose text is not ours to edit.
        const restoredMessage =
          missingWork.length === 0 || message.notification === undefined
            ? undefined
            : {
                text: `${restartCancelledBackgroundWorkNote(missingWork)}\n\n${message.text}`,
                notification: message.notification,
              };
        const notification = projection.turnItems.find(
          (item) =>
            item.type === "notification" &&
            item.id === idAllocator.derive.userTurnItem({ messageId: message.id }),
        );
        const settled = yield* writeWithStartClaim({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          whileProviderTurnsStopped: droppedTurns.map((dropped) => dropped.turn.id),
          events: [
            ...(yield* Effect.forEach(restoredNotes, ({ run: source, work }) =>
              Effect.map(allocateEventId(), (id) => ({
                id,
                type: "run.background-work-cancelled" as const,
                threadId: projection.thread.id,
                runId: source.id,
                providerInstanceId: source.providerInstanceId,
                occurredAt,
                payload: { runId: source.id, restartCancelledBackgroundWork: work },
              })),
            )),
            ...(restoredMessage === undefined
              ? []
              : [
                  {
                    id: yield* allocateEventId(),
                    type: "message.updated" as const,
                    threadId: projection.thread.id,
                    runId: run.id,
                    providerInstanceId: run.providerInstanceId,
                    occurredAt,
                    payload: {
                      ...message,
                      text: restoredMessage.text,
                      notification: {
                        ...restoredMessage.notification,
                        detail: restoredMessage.text,
                      },
                      updatedAt: occurredAt,
                    },
                  },
                ]),
            ...(restoredMessage === undefined || notification?.type !== "notification"
              ? []
              : [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: projection.thread.id,
                    runId: run.id,
                    nodeId: notification.nodeId ?? undefined,
                    providerInstanceId: run.providerInstanceId,
                    occurredAt,
                    payload: {
                      ...notification,
                      detail: restoredMessage.text,
                      updatedAt: occurredAt,
                    },
                  },
                ]),
            ...(yield* Effect.forEach(droppedTurns, (dropped) =>
              Effect.map(allocateEventId(), (id) => ({
                id,
                type: "provider-turn.updated" as const,
                threadId: projection.thread.id,
                runId: dropped.run.id,
                nodeId: dropped.turn.nodeId,
                providerInstanceId: dropped.run.providerInstanceId,
                occurredAt,
                payload: { ...dropped.turn, promptDropped: true as const },
              })),
            )),
            ...(yield* Effect.forEach(
              projection.contextHandoffs.filter(
                (handoff) =>
                  handoff.delivery?.status === "inline" &&
                  handoff.delivery.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
                  (droppedTurns.some((dropped) => handoff.targetRunId === dropped.run.id) ||
                    (cutStartedAt !== null &&
                      DateTime.isGreaterThanOrEqualTo(handoff.updatedAt, cutStartedAt))),
              ),
              ({ delivery: _delivery, ...handoff }) => {
                const owner =
                  droppedTurns.find((dropped) => handoff.targetRunId === dropped.run.id) ??
                  earliestCutTurn;
                return Effect.map(allocateEventId(), (id) => ({
                  id,
                  type: "context-handoff.updated" as const,
                  threadId: projection.thread.id,
                  runId: owner.run.id,
                  providerInstanceId: owner.run.providerInstanceId,
                  occurredAt,
                  payload: { ...handoff, updatedAt: occurredAt },
                }));
              },
            )),
          ],
        });
        if (!settled.committed && !(yield* isCurrentAttemptInStatus("starting"))) return;
        // The restarted start captures the same baseline; never let the two write at once.
        yield* baseline;
        // Refused for a current run: the provider reported how a turn ended during the check, so
        // read the stored outcome.
        if (!settled.committed) return EARLIER_TURN_ENDED;
        return CUT_TURN_SETTLED;
      }
      const now = yield* DateTime.now;
      const handoffContext = resumedHandoffContext ?? handoffContextForThread(loadedProviderThread);
      const { sameNativeThread, handoffUsage, acceptedAttempts } = handoffContext;
      const retryHandoff = resumedRetryHandoff ?? (yield* prepareRetryHandoff(handoffContext));
      // A provider switch hands history over as text only, so files from a request another
      // provider thread never answered (e.g. a voice note that hit a usage limit) ride on this
      // prompt.
      const deliveryRuns = effectiveHandoffs.length === 0 ? [] : yield* handoffRuns;
      const unansweredRunIds = new Set(
        effectiveHandoffs.flatMap((handoff) => {
          if (
            handoff.threadId !== projection.thread.id ||
            handoff.toProviderThreadId !== providerThread.id
          )
            return [];
          // Merge-back ranges number another thread's runs, so only this thread's provider
          // threads count. The destination's own answers still end what is owed.
          const covered = deliveryRuns.filter(
            (source) =>
              source.ordinal >= handoff.coveredRunOrdinals.from &&
              source.ordinal <= handoff.coveredRunOrdinals.to &&
              source.ordinal < run.ordinal &&
              source.providerThreadId !== null &&
              (source.providerThreadId === providerThread.id ||
                handoff.fromProviderThreadIds.includes(source.providerThreadId)),
          );
          const lastAnswered = Math.max(
            0,
            ...covered
              .filter(
                (source) =>
                  source.status === "completed" && !commandMessageIds.has(source.userMessageId),
              )
              .map((source) => source.ordinal),
          );
          return covered
            .filter(
              (source) =>
                source.providerThreadId !== providerThread.id &&
                (source.status === "failed" || source.status === "interrupted") &&
                source.ordinal > lastAnswered,
            )
            .map((source) => source.id);
        }),
      );
      const handedOffAttachments =
        unansweredRunIds.size === 0
          ? []
          : (yield* projectionStore.getTurnStartHistory(input.threadId, [...unansweredRunIds]))
              .filter(
                (item) =>
                  item.type === "user_message" &&
                  item.runId !== null &&
                  unansweredRunIds.has(item.runId),
              )
              .flatMap((item) => (item.type === "user_message" ? item.attachments : []));
      const pendingAttachments = (retry: typeof retryHandoff) =>
        [...retry.attachments, ...handedOffAttachments].filter(
          (attachment, index, all) =>
            all.findIndex((other) => other.id === attachment.id) === index,
        );
      const sideChatHandoffForThread = (targetThread: OrchestrationV2ProviderThread) => {
        if (run.freshContext === true) return undefined;
        if (sideChatHandoff !== undefined) return sideChatHandoff;
        if (contextBoundary > 0) return undefined;
        const hasFullSummary = effectiveHandoffs.some(
          (handoff) => handoff.strategy === "full_thread_summary",
        );
        // Native IDs are only unique within one provider thread.
        const deliveredToTarget = (handoff: OrchestrationV2ContextHandoff) =>
          handoff.toProviderThreadId === targetThread.id &&
          handoff.delivery !== undefined &&
          handoff.delivery.nativeThreadId === targetThread.nativeThreadRef?.nativeId;
        return activeSideChatHandoffs.find(
          (handoff) =>
            (hasFullSummary || isForkHistoryOfRewoundRun(handoff)) && !deliveredToTarget(handoff),
        );
      };
      const carriesPendingContext =
        effectiveHandoffs.length > 0 ||
        retryHandoff.handoffs.length > 0 ||
        pendingAttachments(retryHandoff).length > 0 ||
        sideChatHandoffForThread(loadedProviderThread) !== undefined ||
        turnContext !== "" ||
        noteContinuation;
      const nativeResumeRequested =
        resumeDisposition === "native_resume" && unsentResumeMessage === undefined;
      // A provider without native resume can deliver pending context with a new prompt
      // on the same admitted conversation. Exact continuations still need native resume.
      const resumeWithContext =
        nativeResumeRequested &&
        session.resumeTurn === undefined &&
        carriesPendingContext &&
        !guarded &&
        !plannedWorkResume &&
        !continuityRequired &&
        capturedAdmission.nativeCreationGuard === undefined;
      if (nativeResumeRequested && session.resumeTurn === undefined && !resumeWithContext) {
        yield* settleStartFailure({
          signal: "resume-unsupported",
          title: "Native resume is unavailable",
          error: new ProviderAdapter.ProviderResumeUnsupportedError({
            driver: session.driver,
            providerThreadId: providerThread.id,
          }),
        });
        return;
      }
      const { rollbackKeptBackgroundWork: _superseded, ...currentProviderThread } =
        loadedProviderThread;
      const runningProviderThread: OrchestrationV2ProviderThread = {
        ...currentProviderThread,
        runtimeIdentity: ProviderAdapter.identityForRequest(
          ProviderAdapter.requestedRuntimeIdentity(run.modelSelection, session.driver),
          loadedProviderThread.runtimeIdentity,
        ),
        contextUsage: handoffUsage,
        id: providerThread.id,
        driver: session.driver,
        providerInstanceId: run.providerInstanceId,
        providerSessionId,
        appThreadId: projection.thread.id,
        ownerNodeId: providerThread.ownerNodeId,
        firstRunOrdinal: providerThread.firstRunOrdinal ?? run.ordinal,
        lastRunOrdinal: run.ordinal,
        handoffIds:
          portableForkFallback === undefined
            ? providerThread.handoffIds
            : [...providerThread.handoffIds, portableForkFallback.id],
        forkedFrom: portableForkFallback === undefined ? providerThread.forkedFrom : null,
        status: "active",
        createdAt: providerThread.createdAt,
        updatedAt: now,
      };
      const runningRun: OrchestrationV2Run = {
        ...run,
        ...(rewoundHandoff === undefined ? {} : { contextHandoffId: rewoundHandoff.id }),
        status: "running",
        startedAt: run.startedAt ?? now,
      };
      const runningAttempt: OrchestrationV2RunAttempt = {
        ...attempt,
        ...(runningProviderThread.nativeThreadRef?.nativeId == null
          ? {}
          : { nativeThreadId: runningProviderThread.nativeThreadRef.nativeId }),
        status: "running",
        startedAt: now,
        startedModes: {
          runtimeMode: projection.thread.runtimeMode,
          interactionMode: projection.thread.interactionMode,
        },
      };
      const runningRootNode: OrchestrationV2ExecutionNode = {
        ...rootNode,
        status: "running",
        startedAt: now,
      };
      const events: Array<OrchestrationV2DomainEvent> = [
        ...portableForkEvents,
        {
          id: yield* idAllocator.allocate.event({
            threadId: projection.thread.id,
            providerSessionId,
          }),
          type: "provider-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: session.providerSession,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "provider-thread.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningProviderThread,
        },
        ...(nativeForkTransfer === undefined ||
        portableForkFallback !== undefined ||
        runningProviderThread.nativeThreadRef === null
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                driver: session.driver,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...nativeForkTransfer,
                  targetProviderInstanceId: run.providerInstanceId,
                  targetRunId: run.id,
                  status: "consumed" as const,
                  resolution: {
                    strategy: "native_fork" as const,
                    providerThreadRef: runningProviderThread.nativeThreadRef,
                  },
                  error: null,
                  updatedAt: now,
                  consumedAt: now,
                },
              },
            ]),
        // Shown only once the replacement session commits with the running transition.
        ...(recoveryTurnItem === undefined
          ? []
          : [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "turn-item.updated" as const,
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: recoveryTurnItem,
              },
            ]),
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRun,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "run-attempt.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningAttempt,
        },
        {
          id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
          type: "node.updated",
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: rootNode.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: runningRootNode,
        },
      ];
      if (rewoundHandoff !== undefined) {
        const prior = yield* projectionStore.getTurnItem({
          threadId,
          itemId: idAllocator.derive.runSignalTurnItem({
            runId: rewoundHandoff.targetRunId,
            signal: `context-handoff:${rewoundHandoff.id}`,
          }),
        });
        if (prior?.type === "handoff") {
          const prompt = projection.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === message.id,
          );
          const items: OrchestrationV2TurnItem[] = [
            {
              ...prior,
              runId,
              nodeId: rootNode.id,
              providerThreadId: providerThread.id,
              toProviderThreadId: providerThread.id,
              toModel: run.modelSelection.model,
              ordinal: yield* turnItemPositions.allocate({
                threadId,
                turnItemId: prior.id,
                runId,
                runOrdinal: run.ordinal,
                placement: "run_start",
              }),
              updatedAt: now,
            },
          ];
          if (prompt?.type === "user_message" && prompt.modelSwitch !== undefined) {
            const { modelSwitch: _shownByHandoff, ...userItem } = prompt;
            items.push(userItem);
          }
          for (const item of items) {
            events.push({
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "turn-item.updated",
              threadId,
              runId,
              occurredAt: now,
              providerInstanceId: run.providerInstanceId,
              payload: item,
            });
          }
        }
      }
      // Claude allocates an ID before a query has a generation. An external
      // OpenCode connection can also return an ID without a local generation.
      const recordsFreshNativeId =
        (session.driver === "claudeAgent" || session.driver === "opencode") &&
        (nativeForkTransfer === undefined || validatedFreshFork) &&
        requiredNativeSession === undefined &&
        capturedAdmission.nativeCreationGuard === undefined &&
        providerThread.nativeThreadRef === null &&
        providerThread.runtimeIdentity?.runtimeGeneration === undefined &&
        runningProviderThread.nativeThreadRef?.driver === session.driver &&
        runningProviderThread.runtimeIdentity?.runtimeGeneration === undefined;
      if (validatedFreshFork && !recordsFreshNativeId)
        return yield* admissionError(
          "The fresh fork no longer has its original unbound destination.",
        );
      if (recordsFreshNativeId) {
        if (
          loadedProviderThread.id !== providerThread.id ||
          loadedProviderThread.appThreadId !== input.threadId ||
          loadedProviderThread.providerInstanceId !== run.providerInstanceId ||
          loadedProviderThread.providerSessionId !== providerSessionId ||
          loadedProviderThread.driver !== session.driver ||
          loadedProviderThread.ownerNodeId !== providerThread.ownerNodeId ||
          loadedProviderThread.nativeThreadRef?.strength !== "strong" ||
          !loadedProviderThread.nativeThreadRef.nativeId
        )
          return yield* admissionError("The native load returned a different provider thread.");
        yield* capturedAdmission.revalidate;
      }
      const publishedForkGeneration =
        nativeForkTransfer === undefined
          ? undefined
          : loadedProviderThread.runtimeIdentity?.runtimeGeneration;
      const writeRunning = writeWithStartClaim(
        {
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          loadedFromBackgroundTasks: providerThread.pendingBackgroundTasks ?? [],
          ...(recordsFreshNativeId
            ? {
                runtimeIdentityBoundary: {
                  expectedGeneration: null,
                  expectedProviderThreadIdentity: providerThread,
                },
              }
            : publishedForkGeneration === undefined
              ? {}
              : {
                  runtimeIdentityBoundary: {
                    expectedGeneration: publishedForkGeneration,
                    expectedProviderThreadIdentity: loadedProviderThread,
                  },
                }),
          events,
        },
        true,
      );
      const receipt = nativeFork.acknowledge;
      const runningWrite = yield* receipt === undefined
        ? writeRunning
        : Effect.uninterruptible(
            writeRunning.pipe(Effect.tap((result) => (result.committed ? receipt : Effect.void))),
          );
      if (!runningWrite.committed) {
        return;
      }
      // The write merged in what an older run stored since this run read the thread.
      const [pendingBackgroundTasks] = runningWrite.storedEvents.flatMap(({ event }) =>
        event.type === "provider-thread.updated" ? [event.payload.pendingBackgroundTasks] : [],
      );
      if (recordsFreshNativeId) {
        // The same claim and accepted receipt now authorize the ID recorded
        // by this attempt's guarded write. Native publication still binds
        // the actual query generation when the provider starts.
        const recordedAdmission = yield* admissionService.value.capture({
          threadId: input.threadId,
          run,
          attemptId: attempt.id,
          providerThread: runningProviderThread,
        });
        if (recordedAdmission.nativeCreationGuard !== capturedAdmission.nativeCreationGuard)
          return yield* admissionError(
            "Recording the allocated ID changed the original native guard.",
          );
        capturedAdmission = recordedAdmission;
      }
      // Delegated (app_owned) children run their own runs; getTurnStartContext selects only routable provider-native routes.
      const { routableSubagents } = projection;
      const writeHandoff = Effect.fn("ProviderTurnStartService.persist")(function* (
        handoff: OrchestrationV2ContextHandoff,
        firstWrite = false,
      ) {
        const updatedAt = yield* DateTime.now;
        const { history: _history, ...record } = handoff;
        return yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({
                threadId: projection.thread.id,
              }),
              type: "context-handoff.updated",
              threadId: projection.thread.id,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: updatedAt,
              payload: firstWrite
                ? { ...handoff, updatedAt }
                : { ...record, summaryText: "", bodyOmitted: true, updatedAt },
            },
          ],
        });
      });
      const persistHandoff = (handoff: OrchestrationV2ContextHandoff) =>
        writeHandoff(handoff).pipe(Effect.asVoid);
      const isCachedCommand = Effect.fnUntraced(function* (name: string) {
        if (Option.isNone(providerRegistry)) return false;
        const provider = (yield* providerRegistry.value.getProviders).find(
          (candidate) => candidate.instanceId === run.providerInstanceId,
        );
        const workspace = provider?.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === resolvedRuntimePolicy.cwd,
        );
        const commands = workspace?.slashCommands ?? provider?.slashCommands ?? [];
        return commands.some((command) => command.name === name);
      });
      let inlineDeliveredHandoffs: ReadonlyArray<OrchestrationV2ContextHandoff> = [];
      let restoreDroppedCodexHandoffs = Effect.void;
      let promptDroppedOnTerminal = false;
      const inlineDeliveryLock = yield* Semaphore.make(1);
      let deliveryTarget = { providerThread: runningProviderThread, handoffContext, retryHandoff };
      const revalidateDispatch = Effect.suspend(() =>
        assertAdmission(deliveryTarget.providerThread),
      ).pipe(
        Effect.andThen(() =>
          resumeWithContext && continuityRequired
            ? Effect.fail(admissionError("Goal continuity requires native resume."))
            : Effect.void,
        ),
      );
      const withNativeStartContext = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          withProviderStart,
          Effect.provideService(RequiredNativeSession, requiredNativeSession),
          Effect.provideService(StartAdmission.CurrentPromptStop, (id) =>
            runControls.promptStopped(id).pipe(Effect.mapError(admissionError)),
          ),
          Effect.provideService(CodexPendingStartStop, runControls.wasStopped),
          Effect.provideService(CodexQueuedStartStop, runControls.queuedStartStop),
        );
      const startWithConfiguredEffort = Effect.fn(
        "ProviderTurnStartService.startWithConfiguredEffort",
      )(
        (turnInput: Parameters<typeof session.startTurn>[0], compact = false) =>
          Effect.gen(function* () {
            let dispatchInput = continuationPrompt(turnInput, {
              sameNativeThread,
              noteContinuation,
              context: "",
              userText: turnInput.message.text,
            });
            if (
              session.driver === "codex" &&
              !turnInput.modelSelection.options?.some((option) => option.id === "reasoningEffort")
            ) {
              const settingsResult = yield* currentSettings.getSettings.pipe(Effect.option);
              if (Option.isSome(settingsResult)) {
                const project = yield* projects
                  .get(projection.thread.projectId)
                  .pipe(Effect.catch(() => Effect.succeedNone));
                const settings = resolveProjectSettings(
                  settingsResult.value,
                  projection.thread.projectId,
                  Option.getOrUndefined(project),
                ).settings;
                const defaultSelection = settings.defaultModelSelection ?? undefined;
                const selected = Option.isSome(instanceRegistry)
                  ? yield* instanceRegistry.value.getInstance(turnInput.modelSelection.instanceId)
                  : undefined;
                const snapshot =
                  selected === undefined ? undefined : yield* selected.snapshot.getSnapshot;
                const defaultInstance =
                  defaultSelection === undefined || Option.isNone(instanceRegistry)
                    ? undefined
                    : yield* instanceRegistry.value.getInstance(defaultSelection.instanceId);
                const canonical = normalizeModelSlug(
                  codexModelFamily(turnInput.modelSelection.model),
                  session.driver,
                );
                const model =
                  snapshot?.models.find(
                    (candidate) => candidate.slug === turnInput.modelSelection.model,
                  ) ??
                  snapshot?.models.find((candidate) =>
                    [candidate.slug, ...(candidate.aliases ?? [])].some(
                      (slug) =>
                        normalizeModelSlug(codexModelFamily(slug), session.driver) === canonical,
                    ),
                  );
                const effort = getConfiguredReasoningEffort({
                  modelSelection: turnInput.modelSelection,
                  driverKind: session.driver,
                  capabilities: model?.capabilities ?? undefined,
                  defaultModelSelection: defaultSelection,
                  defaultDriverKind:
                    defaultSelection === undefined
                      ? undefined
                      : (settings.providerInstances[defaultSelection.instanceId]?.driver ??
                        defaultInstance?.driverKind),
                });
                if (effort !== undefined)
                  dispatchInput = { ...dispatchInput, configuredReasoningEffort: effort };
              }
            }
            if (!(yield* isCurrentAttemptInStatus("running"))) return false;
            if (capturedAdmission.revalidateCheckout !== undefined) {
              const revalidateStartAdmission = capturedAdmission
                .revalidateCheckout(dispatchInput.runtimePolicy.cwd)
                .pipe(Effect.andThen(dispatchInput.revalidateStartAdmission ?? revalidateDispatch));
              yield* revalidateStartAdmission;
              dispatchInput = { ...dispatchInput, revalidateStartAdmission };
            } else {
              yield* revalidateDispatch;
            }
            // The adapter confirms the captured continuation session at its native boundary.
            const nativeStart = compact
              ? session.compactThread!(dispatchInput)
              : session.startTurn(dispatchInput);
            yield* withNativeStartContext(
              retryPrePromptStartRefusalOnce(nativeStart, {
                guarded: requiredNativeSession !== undefined,
                // Stop can leave the run running while it interrupts background work, so read
                // the run's stop request too. A failed check still refuses before the prompt.
                stillCurrent: Effect.gen(function* () {
                  if (!(yield* isCurrentAttemptInStatus("running"))) return false;
                  if (yield* projectionStore.hasRunInterruptRequest(projection.thread.id, run.id))
                    return false;
                  yield* dispatchInput.revalidateStartAdmission ?? revalidateDispatch;
                  return true;
                }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterTurnStartError({
                        driver: session.driver,
                        threadId: projection.thread.id,
                        providerThreadId: runningProviderThread.id,
                        runId: run.id,
                        cause,
                        refusedBeforePrompt: true,
                      }),
                  ),
                ),
              }),
            );
            return true;
          }),
        Effect.mapError((cause) =>
          isProviderAdapterTurnStartError(cause)
            ? cause
            : new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: session.driver,
                threadId: projection.thread.id,
                providerThreadId: runningProviderThread.id,
                runId: run.id,
                cause,
              }),
        ),
      );
      const configuredSession = {
        ...session,
        get providerSession() {
          return session.providerSession;
        },
        startTurn: (value: Parameters<typeof session.startTurn>[0]) =>
          startWithConfiguredEffort(value).pipe(Effect.asVoid),
        ...(session.resumeTurn === undefined
          ? {}
          : {
              resumeTurn: (value: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
                withNativeStartContext(session.resumeTurn!(value)),
            }),
        ...(session.compactThread === undefined
          ? {}
          : {
              compactThread: (value: Parameters<typeof session.startTurn>[0]) =>
                startWithConfiguredEffort(value, true).pipe(Effect.asVoid),
            }),
      };
      const dispatchContinuity = goalContinuity.context(
        continuityRecoveryCapability(
          session.driver,
          runningProviderThread.nativeThreadRef?.strength === "strong" &&
            runningProviderThread.runtimeIdentity?.evidenceRevision !== undefined,
        ),
      );
      const admittedSession = StartAdmission.withStartAdmission(
        configuredSession,
        revalidateDispatch,
        dispatchContinuity,
        capturedAdmission.nativeCreationGuard,
      );
      const startWithHandoffs = Effect.fn("ProviderTurnStartService.startWithHandoffs")(
        function* (turnInput: Parameters<typeof session.startTurn>[0], compact = false) {
          const revalidateHandoff = Effect.gen(function* () {
            if (!(yield* isCurrentAttemptInStatus("running")))
              return yield* admissionError("The original attempt stopped before handoff delivery.");
            yield* revalidateDispatch;
          }).pipe(
            Effect.mapError((cause) =>
              isProviderAdapterTurnStartError(cause) ? cause : admissionError(cause),
            ),
          );
          const { providerThread: targetThread, handoffContext, retryHandoff } = deliveryTarget;
          const { budget, deliveredItemIds, reclaimableBudget } = handoffContext;
          const retryHandoffIds = new Set(retryHandoff.handoffs.map((handoff) => handoff.id));
          const storedHandoffs = new Set(effectiveHandoffs);
          const refreshedHandoffs = yield* revalidatePortableHandoffs(
            [...effectiveHandoffs, ...retryHandoff.handoffs],
            projectionStore,
            run,
          );
          // Delivery first stores a retry handoff and a body that revalidation rebuilt. Every
          // other body is already stored.
          const unstoredHandoffIds = new Set(
            refreshedHandoffs.flatMap((handoff) =>
              storedHandoffs.has(handoff) ? [] : [handoff.id],
            ),
          );
          const storeHandoff = (handoff: OrchestrationV2ContextHandoff) =>
            writeHandoff(handoff, unstoredHandoffIds.has(handoff.id)).pipe(
              Effect.tap(() => Effect.sync(() => unstoredHandoffIds.delete(handoff.id))),
            );
          const codexHistory =
            session.driver === "codex"
              ? makeCodexHistoryDeliveryPersistence(storeHandoff, eventSink.withProviderBatch)
              : undefined;
          const prepareDelivery = deliverWithHandoffRecovery(
            {
              handoffs: refreshedHandoffs,
              deferInline: compact || slashCommand,
              providerThread: targetThread,
              runId: run.id,
              budget,
              alreadyDeliveredItemIds: deliveredItemIds,
              ...(session.injectHistory === undefined
                ? {}
                : {
                    inject: (history: ProviderAdapter.ProviderAdapterHistoricalContext) =>
                      session.injectHistory!({
                        providerThread: targetThread,
                        runtimePolicy: turnInput.runtimePolicy,
                        revalidateStartAdmission: revalidateHandoff,
                        ...history,
                      }),
                  }),
              ...(codexHistory ?? {
                persist: (handoff: OrchestrationV2ContextHandoff) =>
                  storeHandoff(handoff).pipe(Effect.asVoid),
              }),
            },
            {
              input: turnInput,
              ...(compact || slashCommand || reclaimableBudget === undefined
                ? {}
                : { compact: session.compactForContextHandoff }),
              revalidate: revalidateHandoff,
              budgetAfter: handoffContext.budgetAfter,
              reclaimableBudget: reclaimableBudget ?? 0,
            },
          );
          const restoreUnsent = (unsent: Effect.Effect<void, unknown>) =>
            unsent.pipe(
              Effect.catchCause(() =>
                Effect.logWarning("Failed to restore unsent context handoffs", { runId: run.id }),
              ),
              Effect.uninterruptible,
            );
          const { delivery, inlineHistory } = yield* Effect.uninterruptibleMask((restore) =>
            restore(prepareDelivery).pipe(
              Effect.map((delivery) => ({
                delivery,
                inlineHistory: codexHistory?.trackInlineStart(
                  eventSink.write,
                  idAllocator,
                  delivery.inlineHandoffs,
                ),
              })),
              Effect.tap(({ delivery, inlineHistory }) =>
                Effect.addFinalizer(() =>
                  delivery.context !== "" && inlineHistory?.closeUnsent() === true
                    ? restoreUnsent(delivery.unsent)
                    : Effect.void,
                ),
              ),
            ),
          );
          if (!(yield* isCurrentAttemptInStatus("running")))
            return yield* restoreUnsent(delivery.unsent);
          const activeSideChatHandoff = sideChatHandoffForThread(targetThread);
          const pendingSideChatHandoff =
            activeSideChatHandoff === undefined
              ? undefined
              : {
                  ...Struct.omit(activeSideChatHandoff, ["delivery"]),
                  targetRunId: run.id,
                  toProviderThreadId: targetThread.id,
                };
          // A handoff an earlier session took goes back to pending until this session takes it.
          const redeliveredSideChatHandoff =
            activeSideChatHandoff?.delivery === undefined ? undefined : pendingSideChatHandoff;
          const deferSideChatContext =
            activeSideChatHandoff !== undefined && (compact || slashCommand);
          // Like history, the side chat context waits for a turn that sends a prompt.
          const sideChatContext =
            activeSideChatHandoff === undefined || deferSideChatContext
              ? ""
              : activeSideChatHandoff.summaryText;
          // Record inline handoffs before startTurn so an immediate dropped terminal can restore them.
          const inlineHandoffs = delivery.inlineHandoffs.map((handoff) =>
            retryHandoffIds.has(handoff.id)
              ? { ...handoff, status: "superseded" as const }
              : handoff,
          );
          if (codexHistory !== undefined) {
            restoreDroppedCodexHandoffs = restoreUnsent(
              Effect.forEach(inlineHandoffs, codexHistory.restoreDropped, { discard: true }),
            );
          }
          inlineDeliveredHandoffs = [
            ...(codexHistory === undefined ? inlineHandoffs : []),
            ...(pendingSideChatHandoff === undefined ? [] : [pendingSideChatHandoff]),
          ];
          const context = [delivery.context, sideChatContext, turnContext]
            .filter((part) => part !== "")
            .join("\n\n");
          const missedAttachments =
            compact || slashCommand
              ? []
              : pendingAttachments(retryHandoff).filter(
                  (missed) =>
                    !turnInput.message.attachments.some((current) => current.id === missed.id),
                );
          if (resumeWithContext && context === "" && missedAttachments.length === 0)
            return yield* new ProviderAdapter.ProviderResumeUnsupportedError({
              driver: session.driver,
              providerThreadId: runningProviderThread.id,
            });
          const requestText = resumeWithContext
            ? `Continue where you left off.${outputSuffix}`
            : userText;
          const startInput = continuationPrompt(turnInput, {
            sameNativeThread,
            noteContinuation: noteContinuation || missedAttachments.length > 0,
            context: slashCommand ? "" : context,
            userText: requestText,
          });
          const inlineContextLength = startInput.message.text.length - requestText.length;
          const inlineStart =
            delivery.context === "" && sideChatContext === "" ? undefined : inlineHistory;
          const prompted = context !== "" || missedAttachments.length > 0;
          const ownText = turnInput.message.text;
          let ranBareCommand = false;
          // A command may ignore its arguments, so anything added to the user's words (a file, a
          // joined steer, context) needs the full prompt.
          const commandName =
            prompted &&
            !turnInput.resume &&
            !compact &&
            turnInput.message.attachments.length === 0 &&
            ownText === providerMessage.text
              ? groupedCommandName(ownText)
              : undefined;
          // The cached list only spares a path the adapter's live lookup, which has the final say.
          const bareCommand =
            commandName !== undefined && (yield* isCachedCommand(commandName))
              ? {
                  text: ownText,
                  onSend: Effect.sync(() => {
                    ranBareCommand = true;
                    inlineDeliveredHandoffs =
                      pendingSideChatHandoff === undefined ? [] : [pendingSideChatHandoff];
                  }),
                }
              : undefined;
          let offerRecorded = false;
          // The delivery lock is held here. The mark and its ownership settle together, so a Stop
          // cannot leave a mark that nothing restores.
          const recordOffer = Effect.suspend(() =>
            // An adapter can send the same prompt again, also after its delivery was recorded.
            offerRecorded || promptDroppedOnTerminal
              ? Effect.void
              : delivery.offered.pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      offerRecorded = true;
                    }),
                  ),
                  Effect.uninterruptible,
                ),
          );
          const onPromptOffer = inlineDeliveryLock
            .withPermits(1)(recordOffer)
            .pipe(
              // Sent without this mark, a lost acceptance would send the history twice.
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: session.driver,
                    threadId: projection.thread.id,
                    providerThreadId: targetThread.id,
                    runId: run.id,
                    cause,
                    refusedBeforePrompt: true,
                  }),
              ),
            );
          // Serialize acceptance writes against dropped-terminal restoration so neither overwrites the other.
          const recordDelivered = inlineDeliveryLock.withPermits(1)(
            Effect.gen(function* () {
              if (promptDroppedOnTerminal) return;
              // After provider acceptance, failed delivery bookkeeping must not stop live ingestion.
              const nativeThreadId = targetThread.nativeThreadRef?.nativeId;
              yield* Effect.forEach(
                [
                  // The inline record builds on the mark, also when an accepted start made no offer.
                  ...(ranBareCommand
                    ? []
                    : [
                        recordOffer.pipe(
                          Effect.ignore({ log: true }),
                          Effect.andThen(delivery.delivered),
                        ),
                      ]),
                  ...((deferSideChatContext || ranBareCommand) &&
                  redeliveredSideChatHandoff !== undefined
                    ? [persistHandoff(redeliveredSideChatHandoff)]
                    : sideChatContext === "" ||
                        ranBareCommand ||
                        activeSideChatHandoff === undefined ||
                        nativeThreadId == null
                      ? []
                      : [
                          persistHandoff({
                            ...activeSideChatHandoff,
                            toProviderThreadId: targetThread.id,
                            delivery: {
                              nativeThreadId,
                              status: "inline" as const,
                              runId: run.id,
                              itemIds: [],
                            },
                          }),
                        ]),
                ],
                (record) =>
                  record.pipe(
                    Effect.catchCause(() =>
                      Effect.logWarning("Failed to record accepted context handoff delivery", {
                        runId: run.id,
                        deliveryStatus: "pending",
                      }),
                    ),
                  ),
                { discard: true },
              );
            }),
          );
          inlineStart?.deferDelivery(recordDelivered);
          const started = yield* startWithConfiguredEffort(
            {
              ...startInput,
              ...(missedAttachments.length === 0
                ? {}
                : {
                    message: {
                      ...startInput.message,
                      attachments: [...missedAttachments, ...turnInput.message.attachments],
                    },
                  }),
              ...(bareCommand === undefined ? {} : { bareCommand }),
              ...(inlineContextLength === 0 ? {} : { inlineContextLength }),
              ...(delivery.inlineHandoffs.length === 0 ? {} : { onPromptOffer }),
            },
            compact,
          ).pipe(
            Effect.provideService(CodexInlineHistoryStart, inlineStart),
            Effect.tapError((error) =>
              refusedBeforePrompt(error) ||
              nativeSessionLoadFailed(error) ||
              promptWasNotApplied(error, { beforeDispatchOnly: codexHistory !== undefined })
                ? restoreUnsent(
                    Effect.all(
                      [
                        delivery.unsent,
                        ...(redeliveredSideChatHandoff === undefined
                          ? []
                          : [persistHandoff(redeliveredSideChatHandoff)]),
                      ],
                      { discard: true },
                    ),
                  )
                : Effect.void,
            ),
          );
          if (!started) return yield* restoreUnsent(delivery.unsent);
          if (inlineStart !== undefined && !inlineStart.acceptedOnAcknowledgement) return;
          yield* recordDelivered;
        },
        Effect.scoped,
        Effect.mapError((cause) =>
          isProviderAdapterTurnStartError(cause)
            ? cause
            : new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: session.driver,
                threadId: projection.thread.id,
                providerThreadId: providerThread.id,
                runId: run.id,
                cause,
              }),
        ),
      );
      // The start, not the resume, found the native session gone (resume was skipped for a loaded
      // thread), and nothing was prompted. Recover as a failed resume does, within this run.
      const recoverLostNativeSession = Effect.fn(
        "ProviderTurnStartService.recoverLostNativeSession",
      )(
        function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          error: ProviderAdapter.ProviderAdapterError,
        ) {
          if (
            resumeFellBack ||
            requireExistingSession ||
            guarded ||
            continuityRequired ||
            capturedAdmission.nativeCreationGuard !== undefined ||
            !nativeSessionLoadFailed(error) ||
            outcomeUnknown(error) ||
            !(yield* isCurrentAttemptInStatus("running")) ||
            (yield* hasPendingWork(runningProviderThread))
          )
            return undefined;
          yield* Effect.logWarning("Recovering provider context in a fresh native session", {
            driver: session.driver,
            providerThreadId: providerThread.id,
            runId,
            reason: "native_session_lost_on_start",
            errorTag: error._tag,
          });
          const previousNativeId = runningProviderThread.nativeThreadRef?.nativeId;
          if (previousNativeId === undefined) return undefined;
          const admitReplacement = revalidatePreparedCheckout().pipe(
            Effect.andThen(assertAdmission(runningProviderThread)),
          );
          const replacement = yield* admitReplacement.pipe(
            Effect.andThen(
              rawSession.ensureThread({
                threadId: projection.thread.id,
                title: projection.thread.title,
                modelSelection: run.modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                providerSessionId,
                existingProviderThread: { ...runningProviderThread, nativeThreadRef: null },
                forceNewNativeThread: true,
              }),
            ),
            Effect.provideService(StartAdmission.CurrentRevalidation, admitReplacement),
            withOpeningStart,
            Effect.provideService(StartAdmission.CurrentHandoffReplacement, {
              runId,
              attemptId: attempt.id,
              providerThreadId: runningProviderThread.id,
              previousNativeId,
              expectedStatus: "running",
            }),
          );
          const replacementNativeId = replacement.nativeThreadRef?.nativeId;
          if (
            replacement.id !== runningProviderThread.id ||
            replacement.appThreadId !== runningProviderThread.appThreadId ||
            replacement.ownerNodeId !== runningProviderThread.ownerNodeId ||
            replacement.providerInstanceId !== runningProviderThread.providerInstanceId ||
            replacement.providerSessionId !== runningProviderThread.providerSessionId ||
            replacement.driver !== runningProviderThread.driver ||
            replacement.nativeThreadRef?.driver !== runningProviderThread.driver ||
            replacement.nativeThreadRef.strength !== "strong" ||
            replacementNativeId == null ||
            replacementNativeId === previousNativeId ||
            (runningProviderThread.runtimeIdentity !== undefined &&
              replacement.runtimeIdentity === undefined)
          )
            return undefined;
          const freshContext = handoffContextForThread(replacement);
          const {
            nativeMetadata: _lostMetadata,
            runtimeIdentity: _lostIdentity,
            ...running
          } = turnInput.providerThread;
          const recoveredThread: OrchestrationV2ProviderThread = {
            ...running,
            ...(replacement.nativeMetadata === undefined
              ? {}
              : { nativeMetadata: replacement.nativeMetadata }),
            nativeThreadRef: replacement.nativeThreadRef,
            ...(replacement.runtimeIdentity === undefined
              ? {}
              : { runtimeIdentity: replacement.runtimeIdentity }),
            nativeConversationHeadRef: replacement.nativeConversationHeadRef,
            contextUsage: freshContext.handoffUsage,
            updatedAt: yield* DateTime.now,
          };
          const { handoff, turnItem, events: recoveryEventList } = yield* recoveryRecords();
          const recoveryWrite = yield* writeWithStartClaim(
            {
              threadId: projection.thread.id,
              runId: run.id,
              activeAttemptId: attempt.id,
              expectedStatus: "running",
              runtimeIdentityBoundary: {
                expectedGeneration: replacement.runtimeIdentity?.runtimeGeneration ?? null,
                expectedActiveProviderThreadId: runningProviderThread.id,
                expectedProviderThreadIdentity:
                  replacement.runtimeIdentity === undefined ? runningProviderThread : replacement,
              },
              events: [
                ...recoveryEventList,
                ...(yield* Effect.forEach(
                  [
                    ...(turnItem === undefined
                      ? []
                      : [{ type: "turn-item.updated" as const, payload: turnItem }]),
                    { type: "provider-thread.updated" as const, payload: recoveredThread },
                    {
                      type: "run-attempt.updated" as const,
                      payload: {
                        ...runningAttempt,
                        nativeThreadId: replacementNativeId,
                      },
                    },
                  ],
                  (event) =>
                    Effect.map(
                      idAllocator.allocate.event({ threadId: projection.thread.id }),
                      (id): OrchestrationV2DomainEvent => ({
                        id,
                        threadId: projection.thread.id,
                        runId: run.id,
                        nodeId: rootNode.id,
                        driver: session.driver,
                        providerInstanceId: run.providerInstanceId,
                        occurredAt: recoveredThread.updatedAt,
                        ...event,
                      }),
                    ),
                )),
              ],
            },
            true,
          );
          if (!recoveryWrite.committed) return undefined;
          const recoveredAdmission = yield* admissionService.value.capture({
            threadId: projection.thread.id,
            run,
            attemptId: attempt.id,
            providerThread: recoveredThread,
          });
          if (recoveredAdmission.nativeCreationGuard !== capturedAdmission.nativeCreationGuard)
            return yield* admissionError("The recovered native binding changed the start guard.");
          capturedAdmission = recoveredAdmission;
          resumeFellBack = true;
          effectiveHandoffs = withRecoveryHandoff(handoff);
          deliveryTarget = {
            providerThread: recoveredThread,
            handoffContext: freshContext,
            retryHandoff: yield* prepareRetryHandoff(freshContext),
          };
          yield* startWithHandoffs({
            ...turnInput,
            providerThread: recoveredThread,
            revalidateStartAdmission: revalidateDispatch.pipe(
              Effect.andThen(turnInput.revalidateStartAdmission ?? Effect.void),
            ),
          });
          return recoveredThread;
        },
        Effect.mapError((cause) =>
          cause._tag === "ProviderAdapterTurnStartError"
            ? cause
            : new ProviderAdapter.ProviderAdapterTurnStartError({
                driver: session.driver,
                threadId: projection.thread.id,
                providerThreadId: providerThread.id,
                runId: run.id,
                cause,
              }),
        ),
      );
      const deliverySession = carriesPendingContext
        ? StartAdmission.withStartAdmission(
            makeDeliverySession(admittedSession, startWithHandoffs),
            revalidateDispatch,
            dispatchContinuity,
            capturedAdmission.nativeCreationGuard,
          )
        : admittedSession;
      // Jones: send only this run's prompt at start instead of joining waiting steers.
      // Deferred steers remain queued and are promoted from current queue state once the
      // provider turn is live, preventing double-delivery on terminal-first snapshots,
      // stale delivery of messages cancelled/edited during startup, and bypassing holds.
      const launch = runExecution.startRootRun({
        goalContinuityContext: dispatchContinuity,
        checkContinuity: () =>
          revalidateDispatch.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: projection.thread.id,
                  providerThreadId: runningProviderThread.id,
                  runId,
                  cause,
                }),
            ),
          ),
        ...(capturedAdmission.nativeCreationGuard === undefined
          ? {}
          : {
              nativeCreationGuard: capturedAdmission.nativeCreationGuard,
            }),
        commandId: CommandId.make(`command:effect:provider-turn.start:${run.id}`),
        appThread: projection.thread,
        providerSessionId,
        session: deliverySession,
        replaceRefusal: (error) =>
          replaceRefusal(error, runningRun, runningAttempt, runningProviderThread),
        run: runningRun,
        rootNode: runningRootNode,
        checkpointScope,
        providerThread: { ...runningProviderThread, pendingBackgroundTasks },
        attempt: runningAttempt,
        attemptId: attempt.id,
        baseline: providerSessions.holdForTurnStart(
          {
            providerSessionId,
            providerThreadId: runningProviderThread.id,
            runOrdinal: runningRun.ordinal,
          },
          baseline,
        ),
        recoverLostNativeSession,
        loadInheritedBackgroundTurnItems: runControls.loadInheritedBackgroundTurnItems,
        ...(!pendingBackgroundTasks?.length
          ? {}
          : {
              loadPendingBackgroundTasks: () =>
                runControls.loadPendingBackgroundTasks(pendingBackgroundTasks),
            }),
        relatedThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.childThreadId === null ? [] : [subagent.childThreadId],
        ),
        relatedProviderThreadIds: routableSubagents.flatMap((subagent) =>
          subagent.providerThreadId === null ? [] : [subagent.providerThreadId],
        ),
        providerTurnOrdinal: nextProviderTurnOrdinal(projection, providerThread.id, attempt.id),
        resume: nativeResumeRequested && !resumeWithContext,
        nativeThreadHasTurns:
          acceptedAttempts.some(
            (source) =>
              source.nativeThreadId !== undefined &&
              source.nativeThreadId === loadedProviderThread.nativeThreadRef?.nativeId,
          ) ||
          (acceptedAttempts.length > 0 &&
            sameNativeThread &&
            !acceptedAttempts.some((source) => source.nativeThreadId !== undefined)),
        readLatestProviderTurnOrdinal: runControls.readLatestProviderTurnOrdinal,
        shouldStartProviderTurn: runControls.shouldStartProviderTurn,
        stoppedBeforeTurn: runControls.wasStopped,
        shouldFinalizeRun: runControls.shouldFinalizeRun,
        hasUnpairedRunInterruptRequest: runControls.hasUnpairedRunInterruptRequest,
        loadRunInterruptReason: runControls.loadRunInterruptReason,
        hasUnacceptedRequest: runControls.hasUnacceptedRequest,
        hasWorkspaceMoved: runControls.hasWorkspaceMoved,
        loadWorktreeHandoffTool: runControls.loadWorktreeHandoffTool,
        loadDroppedInlineHandoffs: () =>
          inlineDeliveryLock.withPermits(1)(
            Effect.gen(function* () {
              promptDroppedOnTerminal = true;
              yield* restoreDroppedCodexHandoffs;
              return inlineDeliveredHandoffs;
            }),
          ),
        loadUnsettledWork: runControls.loadUnsettledWork,
        loadOpenStreamedSteps: runControls.loadOpenStreamedSteps,
        message: {
          messageId: message.id,
          text: userText,
          attachments: promptAttachments,
          ...(carriedSteerMessageIds.length === 0 ? {} : { carriedSteerMessageIds }),
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          ...(message.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: message.scheduledTaskId }),
          ...(message.senderThreadId === undefined
            ? {}
            : { senderThreadId: message.senderThreadId }),
        },
        modelSelection: run.modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
      });
      return launch.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            // Provider startup and its one native-session retry are done. Event consumers
            // can outlive the turn and only need the handoffs that were actually offered.
            projection = { ...projection, contextHandoffs: [] };
          }),
        ),
      );
    });

    const sharedCheckoutRoots = Effect.fn("ProviderTurnStartService.sharedCheckoutRoots")(
      function* (project: ProjectStore.ProjectRow, policyPaths: ReadonlyArray<string>) {
        const folders = yield* projectFolders(project).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        const paths = new Set([
          project.workspaceRoot,
          ...folders.map((folder) => folder.path),
          ...policyPaths,
        ]);
        const roots = yield* Effect.forEach(
          paths,
          (folder) => {
            const cwd = path.resolve(folder);
            return gitWorkflow.repositoryRoot(cwd).pipe(
              Effect.orElseSucceed(() => null),
              Effect.map((root) => root ?? cwd),
            );
          },
          { concurrency: 8 },
        );
        return { paths, roots };
      },
    );

    const runStart: RunStart = Effect.fn("ProviderTurnStartService.start")(
      function* (input: RunStartInput) {
        let replacement: CodexAuto.Replacement | undefined;
        const onRebound = (target: CodexAuto.Replacement) => {
          replacement = target;
        };
        const unsent: ParkedStart.UnsentProof = { proven: input.neverTried === true };
        let startingRun: OrchestrationV2Run | undefined;
        const captureStartingRun = (run: OrchestrationV2Run) => {
          startingRun = run;
        };
        yield* Effect.gen(function* () {
          // Storage cleanup removes worktrees under the same lease. Only startup
          // holds it; the provider turn runs after it is released.
          const { thread } = yield* projectionStore.getThreadRecords(input.threadId, []);
          let admission: Effect.Success<ReturnType<typeof launches.acquire>> | undefined;
          if (input.launchSlot && isDelegatedAppThread(thread)) {
            const { runs, messages } = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["runs", "messages"],
              {
                runIds: [input.runId],
                messageRunIds: [input.runId],
                messageRoles: ["user"],
              },
            );
            const run = runs[0];
            if (
              run?.status === "starting" &&
              run.activeAttemptId !== null &&
              messages.some(
                (message) => message.id === run.userMessageId && message.createdBy === "agent",
              )
            ) {
              captureStartingRun(run);
              admission = yield* launches.acquire(
                run.providerInstanceId,
                thread.delegatedFrom?.threadId ?? thread.lineage.parentThreadId ?? thread.id,
                run.activeAttemptId,
                {
                  ...input.launchSlot,
                  cwd: runtimePolicy
                    .resolve({
                      thread,
                      modelSelection: run.modelSelection,
                      includeWorkspace: false,
                    })
                    .pipe(
                      Effect.map((policy) => policy.cwd),
                      Effect.orElseSucceed(() => null),
                    ),
                },
                run.modelSelection.model,
                thread.worktreePath === null ? undefined : path.resolve(thread.worktreePath),
              );
            }
          }
          const nativeFork = yield* makeNativeFork(providerSessions.holdForTurnStart);
          // Jones: the turn duty keeps this checkout from retirement for the whole
          // turn, and turn claims let checkout recreation rebind its hold.
          const runIn = (
            thread: OrchestrationV2AppThread,
            initialPolicyPaths: ReadonlyArray<string>,
            initialInput: RunStartInput,
          ): Effect.Effect<void, unknown, Effect.Services<ReturnType<typeof start>>> =>
            WorkspaceDuty.withDuty(
              thread.worktreePath,
              "turn",
              input.runId,
              Effect.gen(function* () {
                let policyPaths = initialPolicyPaths;
                let startInput = initialInput;
                // Settling a turn a restart cut off, or moving to a compacted session, changes what a
                // start reads, so it starts again; each can happen once.
                const leased = Effect.gen(function* () {
                  const project =
                    thread.worktreePath === null
                      ? yield* projects
                          .get(thread.projectId, { includeDeleted: true })
                          .pipe(Effect.map(Option.getOrUndefined))
                      : undefined;
                  const cwd = thread.worktreePath ?? project?.workspaceRoot;
                  const shared = project
                    ? yield* sharedCheckoutRoots(project, policyPaths)
                    : undefined;
                  const attempt = (attemptInput: RunStartInput) =>
                    start(
                      attemptInput,
                      captureStartingRun,
                      admission?.valid,
                      shared?.paths,
                      onRebound,
                      nativeFork,
                      unsent,
                    );
                  const restartSettled = () =>
                    Effect.suspend(() => {
                      const expectedAttemptId = startingRun?.activeAttemptId;
                      return expectedAttemptId == null
                        ? Effect.undefined
                        : attempt({ ...startInput, expectedAttemptId });
                    });
                  const startSettled = Effect.gen(function* () {
                    let started = yield* attempt(startInput);
                    while (started === EARLIER_TURN_ENDED || started === CUT_TURN_SETTLED) {
                      started = yield* restartSettled();
                    }
                    return started;
                  });
                  if (cwd === undefined) return yield* startSettled;
                  const resolvedCwd = path.resolve(cwd);
                  // Jones: opening a provider re-enters the exclusive lease on this checkout, which
                  // a shared turn-start hold would deadlock.
                  return yield* withTurnStartReservation(
                    fileSystem,
                    path,
                    resolvedCwd,
                    withWorkspaceLeases(shared?.roots ?? [resolvedCwd], startSettled),
                  );
                });
                // Keep the checkout's queue position across setup, without holding the git lease.
                let providerTurn = yield* leased;
                while (
                  providerTurn === RETRY_ADMISSION ||
                  providerTurn === NATIVE_FORK_PENDING ||
                  (providerTurn &&
                    ("retryCheckout" in providerTurn || "worktreeSetup" in providerTurn))
                ) {
                  if (providerTurn === RETRY_ADMISSION) {
                    if (!admission) return;
                    yield* admission.retry;
                    startInput = input;
                  } else if (providerTurn === NATIVE_FORK_PENDING) {
                    yield* nativeFork.settled;
                    const current = (yield* projectionStore.getThreadRecords(input.threadId, []))
                      .thread;
                    if (current.worktreePath !== thread.worktreePath)
                      return yield* runIn(current, policyPaths, startInput);
                  } else if (providerTurn.retryCheckout !== undefined) {
                    const retry = providerTurn.retryCheckout;
                    // A checkout assigned while queued needs its own turn duty.
                    if (retry.thread.worktreePath !== thread.worktreePath)
                      return yield* runIn(retry.thread, retry.policyPaths, startInput);
                    // A policy override can name a cwd outside the project. Lease it on retry, but
                    // resolve grants again under the new leases in case a folder was removed.
                    policyPaths = retry.policyPaths;
                  } else {
                    const setup = yield* providerTurn.worktreeSetup;
                    if (!setup) return;
                    startInput = { ...input, expectedAttemptId: setup.expectedAttemptId };
                  }
                  providerTurn = yield* leased;
                }
                if (providerTurn !== undefined) {
                  // Run execution owns finalization after the running write. A later
                  // failure must not settle a replacement attempt committed by steering.
                  yield* providerTurn.pipe(
                    Effect.catchCauseIf(
                      (cause) => !Cause.hasInterruptsOnly(cause) && !terminalStartFailure(cause),
                      (cause) =>
                        Effect.logWarning(
                          "Run execution failed after starting",
                          { runId: input.runId },
                          cause,
                        ),
                    ),
                  );
                }
              }),
            );
          yield* CheckoutRecreation.withTurnClaims(input.runId, runIn(thread, [], input));
        }).pipe(
          Effect.scoped,
          Effect.catchTags({
            DelegateQuotaExceeded: ({ resetAt }: { readonly resetAt: string }) => {
              if (startingRun?.activeAttemptId == null || startingRun.rootNodeId == null)
                return Effect.fail(
                  new ProviderTurnStartRunStateMissingError({ runId: input.runId }),
                );
              return service.failStartingRun({
                threadId: input.threadId,
                runId: input.runId,
                attemptId: startingRun.activeAttemptId,
                rootNodeId: startingRun.rootNodeId,
                resetAt,
              });
            },
          }),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) => {
              const failure = Cause.squash(cause);
              const owner =
                startingRun?.activeAttemptId == null || startingRun.rootNodeId == null
                  ? {}
                  : {
                      attemptId: startingRun.activeAttemptId,
                      rootNodeId: startingRun.rootNodeId,
                    };
              // Jones: a start error keeps its own typed cause (for example a
              // checkout RecreationHold), as the receiving owner did; only the
              // captured attempt ownership is added.
              if (isProviderTurnStartError(failure))
                return Effect.fail(
                  failure.attemptId !== undefined
                    ? failure
                    : new ProviderTurnStartError({
                        runId: failure.runId,
                        ...(failure.cause === undefined ? {} : { cause: failure.cause }),
                        ...owner,
                      }),
                );
              return Effect.fail(
                new ProviderTurnStartError({ runId: input.runId, cause: failure, ...owner }),
              );
            },
          ),
        );
        return replacement;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderTurnStartError(cause)
              ? cause
              : new ProviderTurnStartError({ runId: input.runId, cause }),
          ),
        ),
    );

    const captureStartFailure = Effect.fn("ProviderTurnStartService.captureStartFailure")(
      function* (input: { readonly threadId: ThreadId; readonly runId: RunId }) {
        const projection = yield* projectionStore.getTurnStartContext(input.threadId, input.runId);
        const run = projection.runs.find((row) => row.id === input.runId);
        if (run !== undefined && run.status !== "starting") return (_cause: unknown) => Effect.void;
        const attempt = projection.attempts.find((row) => row.id === run?.activeAttemptId);
        const rootNode = projection.nodes.find((row) => row.id === run?.rootNodeId);
        if (
          run === undefined ||
          attempt === undefined ||
          rootNode === undefined ||
          run.providerThreadId === null
        )
          return yield* new ProviderTurnStartError({
            runId: input.runId,
            cause: "Prepared run failure ownership is unavailable.",
          });
        return (cause: unknown) =>
          Effect.gen(function* () {
            yield* writeBeforeStart({
              run,
              attempt,
              rootNode,
              turnItems: projection.turnItems,
              signal: "provider-start-execution-failure",
              status: "failed",
              startFailureCause: cause,
              now: yield* DateTime.now,
              providerInstanceId: run.providerInstanceId,
              itemProviderThreadId: run.providerThreadId,
              item: {
                type: "error",
                title: "Provider turn failed to start",
                failure: makeProviderFailure({
                  cause,
                  class: "provider_error",
                  message: "Provider start could not retain its original execution authority.",
                }),
              },
            });
          }).pipe(
            Effect.mapError((cause) => new ProviderTurnStartError({ runId: input.runId, cause })),
          );
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProviderTurnStartError(cause)
              ? cause
              : new ProviderTurnStartError({ runId: input.runId, cause }),
          ),
        ),
    );

    // Jones: with workspace lifecycle configured, the start runs as one issued
    // native operation that rechecks run ownership at each lifecycle boundary.
    const attestStart = Effect.fn("ProviderTurnStartService.attestWorkspaceStart")(function* <
      A,
      E,
      R,
    >(
      input: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly guard?: NativeProvider.NativeProviderExecutionGuard;
      },
      effect: Effect.Effect<A, E, R>,
    ) {
      if (Option.isNone(yield* Effect.serviceOption(WorkspaceLifecycleService)))
        return yield* effect;
      const admitted = yield* projectionStore.getThreadRecords(input.threadId, ["runs"], {
        runIds: [input.runId],
      });
      const admittedRun = admitted.runs.find((run) => run.id === input.runId);
      const originalAttempt = admittedRun?.activeAttemptId;
      const originalRootNodeId = admittedRun?.rootNodeId ?? null;
      return yield* withOperation(
        {
          id: `run:${input.runId}`,
          kind: input.guard ? "native-start" : "provider-start",
          threadId: input.threadId,
          boundaries: ["start", "resume", "recreate"],
          sqlOnly: input.guard === undefined,
          check: Effect.gen(function* () {
            if (input.guard)
              yield* NativeProvider.assertNativeProviderStartOperation(
                input.guard,
                input.threadId,
                input.runId,
              );
            const ownershipError = () =>
              new ProviderTurnStartError({
                runId: input.runId,
                cause: "Native run ownership changed before workspace use.",
              });
            const readVerified = (attemptId: RunAttemptId, rootNodeId: NodeId) =>
              projectionStore.getThreadRecords(input.threadId, ["runs", "attempts", "nodes"], {
                runIds: [input.runId],
                attemptIds: [attemptId],
                nodeIds: [rootNodeId],
              });
            const readCurrent = Effect.gen(function* () {
              if (originalAttempt != null && originalRootNodeId !== null) {
                const initial = yield* readVerified(originalAttempt, originalRootNodeId);
                const initialActive = initial.runs.find((run) => run.id === input.runId);
                if (
                  initialActive !== undefined &&
                  ["starting", "running"].includes(initialActive.status) &&
                  initialActive.activeAttemptId === originalAttempt &&
                  initialActive.rootNodeId !== null &&
                  initialActive.rootNodeId !== originalRootNodeId
                ) {
                  return yield* readVerified(
                    initialActive.activeAttemptId,
                    initialActive.rootNodeId,
                  );
                }
                return initial;
              }
              const probe = yield* projectionStore.getThreadRecords(input.threadId, ["runs"], {
                runIds: [input.runId],
              });
              const probed = probe.runs.find((run) => run.id === input.runId);
              if (
                !probed ||
                !["starting", "running"].includes(probed.status) ||
                !probed.activeAttemptId ||
                !probed.rootNodeId ||
                (originalAttempt !== undefined && originalAttempt !== probed.activeAttemptId)
              )
                return yield* ownershipError();
              return yield* readVerified(probed.activeAttemptId, probed.rootNodeId);
            });
            const current = yield* readCurrent;
            const active = current.runs.find((run) => run.id === input.runId);
            if (
              !active ||
              !["starting", "running"].includes(active.status) ||
              !active.activeAttemptId ||
              (originalAttempt !== undefined && originalAttempt !== active.activeAttemptId) ||
              !current.attempts.some(
                (attempt) => attempt.id === active.activeAttemptId && attempt.runId === active.id,
              ) ||
              !current.nodes.some((node) => node.id === active.rootNodeId)
            )
              return yield* ownershipError();
          }),
        },
        effect,
      );
    });
    const attestedStart = <A>(
      input: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly guard?: NativeProvider.NativeProviderExecutionGuard;
      },
      effect: Effect.Effect<A, ProviderTurnStartError>,
    ) =>
      attestStart(
        input,
        WorkspaceLifecycle.inheritOriginalTransition(
          `turn-start:${input.runId}`,
          { runId: input.runId, threadId: input.threadId },
          effect,
        ),
      ).pipe(
        Effect.mapError((cause) =>
          isProviderTurnStartError(cause)
            ? cause
            : new ProviderTurnStartError({ runId: input.runId, cause }),
        ),
      );

    const service: ProviderTurnStartServiceV2Shape = ProviderTurnStartServiceV2.of({
      captureStartFailure,
      start: Effect.fn("ProviderTurnStartService.attestedStart")(function* (input) {
        const replacement = yield* attestedStart(input, runStart(input));
        if (replacement === undefined) return;
        // Session opening advanced the registry beyond the first :start. Keep the
        // worker claim, but give the replacement its own :start and :resume records.
        const parent = Option.getOrUndefined(
          yield* Effect.serviceOption(WorkspaceLifecycle.OriginalNativeTransition),
        );
        const { runId, threadId } = input;
        const { attemptId } = replacement;
        yield* WorkspaceLifecycle.withOriginalTransition(
          `${parent?.id ?? `turn-start:${runId}`}:attempt:${attemptId}`,
          { parent, runId, threadId, attemptId },
          attestedStart(
            input,
            runStart({
              ...input,
              expectedAttemptId: attemptId,
              autoReplacement: replacement,
              willRetry: false,
              neverTried: false,
            }),
          ),
        );
      }),
      startNative: Effect.fn("ProviderTurnStartService.startNative")(
        function* (input) {
          yield* NativeProvider.assertNativeProviderStartOperation(
            input.guard,
            input.threadId,
            input.runId,
          );
          yield* runStart({
            threadId: input.threadId,
            runId: input.runId,
            nativeCreationGuard: input.guard,
          });
          const evidence = NativeProvider.readNativeProviderAcknowledgement(input.guard);
          if (evidence === undefined)
            return yield* new ProviderTurnStartError({
              runId: input.runId,
              cause: "Native start did not receive its direct whole-operation acknowledgement.",
            });
          return evidence;
        },
        (effect, input) =>
          attestedStart(
            input,
            effect.pipe(
              Effect.mapError((cause) =>
                isProviderTurnStartError(cause)
                  ? cause
                  : new ProviderTurnStartError({ runId: input.runId, cause }),
              ),
            ),
          ),
      ),
      failStartingRun: Effect.fn("ProviderTurnStartService.failStartingRun")(
        function* ({
          threadId,
          runId,
          attemptId,
          rootNodeId,
          message,
          resetAt,
          cause,
          neverTried,
          unreleasedProviderThread,
        }) {
          const projection = yield* projectionStore.getTurnStartContext(threadId, runId);
          const run = projection.runs.find((candidate) => candidate.id === runId);
          if (
            run === undefined ||
            run.status !== "starting" ||
            run.activeAttemptId !== attemptId ||
            run.rootNodeId !== rootNodeId
          )
            return;
          const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
          const attempt = projection.attempts.find(
            (candidate) => candidate.id === run.activeAttemptId,
          );
          if (rootNode === undefined || attempt === undefined) {
            return yield* new ProviderTurnStartRunStateMissingError({ runId });
          }
          // Jones: a refused handoff detached nothing, and the start that follows it has not run.
          const refusedTransfer = findTransferRefusal(cause);
          const blocker = ParkedStart.startBlocker(refusedTransfer);
          const queuedMessage = projection.messages.find(
            (candidate) => candidate.id === run.userMessageId,
          );
          if (
            neverTried === true &&
            blocker !== undefined &&
            queuedMessage !== undefined &&
            ParkedStart.mayPark({ thread: projection.thread, message: queuedMessage, run, attempt })
          ) {
            yield* ParkedStart.park({
              write: eventSink.writeIfRunCurrent,
              idAllocator,
              run,
              attemptId,
              turnItems: projection.turnItems,
              blocker,
            });
            return;
          }
          const now = yield* DateTime.now;
          const providerThread =
            unreleasedProviderThread === undefined
              ? undefined
              : projection.providerThreads.find(
                  (candidate) => candidate.id === unreleasedProviderThread.id,
                );
          yield* writeBeforeStart({
            run,
            rootNode,
            attempt,
            turnItems: projection.turnItems,
            signal: "provider-turn-start-failure",
            status: "failed",
            now,
            ...(unreleasedProviderThread === undefined || providerThread === undefined
              ? {}
              : {
                  providerThreadUpdate: {
                    ...providerThread,
                    providerInstanceId: unreleasedProviderThread.providerInstanceId,
                    providerSessionId: unreleasedProviderThread.providerSessionId,
                    updatedAt: now,
                  },
                }),
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: run.providerThreadId,
            item: {
              type: "error",
              title: "Turn failed to start",
              failure: resetAt
                ? makeProviderFailure({
                    class: "usage_limit",
                    message: `Provider usage limit reached. Try again at ${resetAt}.`,
                    resetAt,
                  })
                : unstartedFailure(refusedTransfer?.message ?? message, cause),
            },
          });
        },
        (effect, { runId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnStartRunStateMissingError(cause)
                ? cause
                : new ProviderTurnStartError({ runId, cause }),
            ),
          ),
      ),
    });
    return service;
  }),
);
