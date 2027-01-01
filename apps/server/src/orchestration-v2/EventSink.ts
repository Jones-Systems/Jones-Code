import { makeRefusedStarts } from "../jones/provider/RefusedStarts.ts";
import { ClaudeStopWrites, makeClaudeStarts } from "../jones/provider/StartAdmission.ts";
import { commitRotation, type RotationCommitInput } from "../jones/dispatcher/slotStore.ts";
import * as NodeUtil from "node:util";

import {
  isQuestionAnswerCommandId,
  makeQuestionAnswerStore,
  startedAnswer,
  type QuestionAnswerBinding,
} from "../jones/remoteAdmissionIntegration/QuestionAnswerCommand.ts";
import {
  type RecordedLifecycleEvent as OrchestrationV2DomainEvent,
  type RecordedStoredLifecycleEvent as OrchestrationV2StoredEvent,
} from "./RecordedTypes.ts";
import {
  type MessageId,
  CommandId,
  ProviderThreadId,
  type ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  NodeId,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  ProviderRuntimeEvidenceCapture,
  RequestedRuntimeIdentity,
} from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2PrivateEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderRef,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderThreadNativeMetadata,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import {
  LegacyStorageError,
  type LegacyPreflightReceipt,
} from "../jones/legacyBootstrap/StorageSchema.ts";
import * as LegacyStorage from "../jones/legacyBootstrap/Storage.ts";
import * as LegacyCleanup from "../jones/legacyBootstrap/TerminalCleanupWorker.ts";
import * as LegacyTransaction from "../jones/legacyBootstrap/Transaction.ts";
import * as LegacyDecision from "../jones/legacyBootstrap/Decision.ts";
import {
  canonicalLegacyPayload,
  legacyBootstrapBirth,
  sameLegacyBootstrapPolicy,
} from "./LegacyBootstrap.ts";
import { makeDispatchGuard, DispatchGuardRejected } from "./DispatchGuard.ts";
const isDispatchGuardRejected = Schema.is(Schema.suspend(() => DispatchGuardRejected));
import * as IdleWorktreeAdmission from "../jones/orchestration/IdleWorktreeAdmission.ts";
import * as ImportedChoice from "../jones/importedHistory/ImportedHistoryChoice.ts";
import * as ImportedHistoryCommit from "../jones/importedHistory/ImportedHistoryCommit.ts";
import {
  autoSettlementRecoveryReason,
  makeUsageLimitRecoveryTransaction,
  type UsageLimitClaim,
} from "../jones/usageLimitRecovery/Transaction.ts";
import * as WorkspaceInterrupt from "../jones/orchestration/WorkspaceInterrupt.ts";
import { captureNativeProviderSettlementProof } from "../jones/workstreams/nativeProvider/settlementProof.ts";
import type { TaskContinuationCommitContext } from "../jones/taskContinuation/commitContext.ts";
import type { ProviderConversationReselectionCommitContext } from "../jones/runtime/ProviderConversationReselection.ts";
import {
  makeDeletionAdmission,
  type DeletionAdmissionInput,
  type DeletionPolicyRead,
  type DeletionLiveRead,
} from "../jones/cleanup/DeletionAdmission.ts";
import * as DeletionWriterFence from "../jones/cleanup/DeletionWriterFence.ts";
import type {
  DeletionWorktreeRemovalTargetV1,
  DeletionWorktreeRemovalStartV1,
} from "../jones/cleanup/DeletionWorktreeRemovalTypes.ts";
import type { DeletionWorktreeRemovalObservationV1 } from "../jones/cleanup/DeletionWorktreeRemoval.ts";
import * as NodePath from "@effect/platform-node/NodePath";
import * as CheckoutIntent from "../jones/ordinaryCheckout/CheckoutIntent.ts";
import * as CheckoutCommit from "../jones/ordinaryCheckout/CheckoutCommit.ts";
import * as SharedAdmission from "../jones/cleanup/sharedAdmission/Protocol.ts";
import { CheckoutError } from "../jones/ordinaryCheckout/CheckoutProtocol.ts";
import {
  decodedCommand,
  planDigests,
} from "../jones/ordinaryCheckout/CheckoutPreparationSchema.ts";
import { makeOwnerSelectionStore } from "../jones/threadConfiguration/ownerSelectionStore.ts";
import {
  isPhysicalLaunchWorkspaceCurrent,
  isReservedAutoLaunchCommand,
  matchesAutoLaunch,
  type AccountBinding,
  type AutoLaunchCommit,
  type AutoLaunchDecision,
  type AutoLaunchWorkspace,
} from "../jones/accountRouting/accountBinding.ts";
import { makeAccountBindingStore } from "../jones/accountRouting/accountBindingStore.ts";
import type { ThreadSelfConfigurationCommitContext } from "../jones/threadConfiguration/ThreadSelfConfiguration.ts";
import * as CodexFailoverStore from "../jones/codexFailover/CodexFailoverStore.ts";
import type { HoldReservation, RefusalReason } from "../jones/startRefusal/model.ts";
import {
  bindRecreatedCheckout,
  type ExpectedCheckout,
} from "../jones/workspaceRecreation/BindingCommit.ts";
import { makeJonesTablePresence } from "../jones/persistence/JonesTablePresence.ts";
import * as GuardHolds from "../jones/destructiveGuardHold/store.ts";
import { makeCancellationStore } from "../jones/mcp/userResponseRequest/CancellationStore.ts";
import { makeDependencyStore } from "../jones/threadResultDependencies/DependencyStore.ts";
import * as DependencyChanges from "../jones/threadResultDependencies/DependencyChanges.ts";
import { ChangedThreads } from "../jones/threadResultDependencies/ChangeTracking.ts";
import { acceptEvents as acceptDependencyEvents } from "../jones/threadResultDependencies/TransactionHooks.ts";
import {
  AlwaysShowChanged,
  clearAlwaysShowForEvents,
} from "../jones/workstreams/personal/alwaysShowEvents.ts";
import * as PersonalWorkstreams from "../jones/workstreams/personal/service.ts";
import type {
  OpenRequest,
  WakeCommit,
} from "../jones/threadResultDependencies/DependencyCommit.ts";
import type { ThreadTitleCommitContext } from "../jones/threadTitle/commitContext.ts";
import type { CodexFailoverCommitContext } from "../jones/codexFailover/CodexFailover.ts";
import { makeSettlementRestoreStore } from "../jones/settlementRestore/store.ts";
import {
  type PullRequestSettlement,
  settlementNotice,
} from "../jones/orchestration/PullRequestSettlement.ts";
import {
  makeQueueHoldStore,
  acceptQueueHoldEvents,
  type QueueHoldOrigin,
  type QueueHoldIntent,
} from "../jones/orchestration/QueueHoldStore.ts";
import * as RuntimeStop from "../jones/runtime/RuntimeStopSqlite.ts";
import * as QueuedAction from "../jones/orchestration/QueuedActionBasis.ts";
import * as StartRefusal from "../jones/startRefusal/Store.ts";
import { readUnreleasedStartBirth } from "../jones/provider/UnsentStartProof.ts";
import {
  admitsRestartContinuation,
  maySettleRecoveryStartFailure,
} from "../jones/provider/RecoveryStartParentStop.ts";
import {
  isTaskStopEffect,
  makeTaskStopStore,
  TASK_OWNED_STOP_RECEIPT,
  type TaskStopCommit,
} from "../jones/remoteDelegation/StopScope.ts";
import { makeDelegatedLaunchFences } from "../jones/remoteDelegation/LaunchFences.ts";
import * as RemoteSendReceipts from "../jones/orchestration/RemoteSendReceiptStore.ts";
import {
  recordSelfSettlementProjectRemaining,
  type SelfSettlementProjectRemaining,
} from "../jones/settlementOrigins/projectRemaining.ts";
import * as RuntimeEvidenceGuard from "../jones/orchestration/RuntimeEvidenceGuard.ts";
import * as HistoricalTerminalHistory from "../jones/orchestration/HistoricalTerminalHistory.ts";
import * as SupersededTerminalTrace from "../jones/orchestration/SupersededTerminalTrace.ts";
import {
  revalidateRuntimeUseAttachmentBeforePublication,
  validateRuntimeUseAttachmentPublication,
} from "../jones/cleanup/RuntimeUseAttachment.ts";
import * as RetirementEvents from "../jones/workspaceRetirement/EventIntegration.ts";
import * as WorkspaceLifecycle from "../jones/workspaceLifecycle/NativeBoundary.ts";
import * as WorkspaceProvenance from "../jones/workspaceLifecycle/Provenance.ts";
import * as WorkspaceProvenanceStore from "../jones/workspaceLifecycle/TransitionStore.ts";
import { PreparedStartCheckout } from "../jones/workspaceLifecycle/PreparedStartCheckout.ts";
import * as UpdateAdmissionFence from "../jones/updates/UpdateAdmissionFence.ts";
import * as NativeCreationRepository from "../jones/nativeCreation/NativeCreationRepository.ts";
import { refusePublicNativeReservation } from "../jones/nativeCreation/NativeCreationStageDispatch.ts";
import { identityForRequest } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderCommitBatch from "./ProviderCommitBatch.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as Statement from "effect/sql/Statement";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { replayAndBufferProjectedLiveEvents } from "./LiveStreamBudget.ts";
import type { UnsequencedProjectEvent } from "../persistence/OrchestrationEventStore.ts";
import { isPublicStoredOrchestrationEvent, projectStoredEventForWire } from "./WireProjection.ts";
import { makeRunOutcomeRecorder, type RunOutcome } from "./RunMetrics.ts";

import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { makeStreamingTextLinker } from "./streamingText.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isSharedAdmissionError = Schema.is(SharedAdmission.AdmissionError);

export class EventSinkWriteError extends Schema.TaggedError<EventSinkWriteError>()(
  "EventSinkWriteError",
  {
    eventCount: Schema.Number,
    commandId: Schema.optional(CommandId),
    cause: Schema.optional(Schema.Defect()),
    queueAdvanceDeferred: Schema.optional(Schema.Literal(true)),
  },
) {
  override get message(): string {
    return `Failed to write ${this.eventCount} orchestration V2 event(s).`;
  }
}

const isEventSinkWriteError = Schema.is(EventSinkWriteError);
export const isQueueAdvanceDeferred = (
  cause: unknown,
): cause is EventSinkWriteError & { readonly queueAdvanceDeferred: true } =>
  isEventSinkWriteError(cause) && cause.queueAdvanceDeferred === true;

export class EventSinkStreamError extends Schema.TaggedError<EventSinkStreamError>()(
  "EventSinkStreamError",
  {
    threadId: Schema.optional(ThreadId),
    afterSequence: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.threadId === undefined
      ? "Failed to stream orchestration V2 events."
      : `Failed to stream orchestration V2 events for thread ${this.threadId}.`;
  }
}

export const EventSinkV2Error = Schema.Union([EventSinkWriteError, EventSinkStreamError]);
export type EventSinkV2Error = typeof EventSinkV2Error.Type;

interface ProviderBatchPublication {
  readonly publish: Array<Effect.Effect<void>>;
  readonly projection: ProjectionStore.ProviderBatchProjection;
  eventCount: number;
}
const CurrentProviderBatch = Context.Reference<ProviderBatchPublication | undefined>(
  "t3/orchestration-v2/EventSink/CurrentProviderBatch",
  { defaultValue: () => undefined },
);
// Projecting `provider-thread.updated` also rewrites its app thread's row.
const projectedThreadIds = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  events.flatMap((event) =>
    event.type === "provider-thread.updated" && event.payload.appThreadId !== null
      ? [event.threadId, event.payload.appThreadId]
      : [event.threadId],
  );

interface RuntimeWriteContext {
  readonly skipUnchangedProviderNodes?: boolean;
  readonly backgroundShellRosterClosedFor?: RunAttemptId;
  readonly keepCursorBackgroundRoster?: true;
  readonly historicalTerminal?: HistoricalTerminalHistory.HistoricalTerminalInput;
  readonly runtimeIdentityRequest?: RequestedRuntimeIdentity;
  readonly runtimeIdentityPreviousRequest?: RequestedRuntimeIdentity;
  readonly runtimeEvidence?: ProviderRuntimeEvidenceCapture;
  readonly runtimeIdentityObservation?: RequestedRuntimeIdentity;
  readonly runtimeIdentityBoundary?: {
    readonly expectedGeneration: string | null;
    readonly expectedActiveProviderThreadId?: ProviderThreadId;
    readonly expectedProviderThreadIdentity?: Pick<
      OrchestrationV2ProviderThread,
      | "id"
      | "appThreadId"
      | "driver"
      | "providerInstanceId"
      | "providerSessionId"
      | "nativeThreadRef"
    >;
  };
  readonly settleRunOnLostRuntimeEvidence?: boolean;
}

type EffectCancellation = Omit<
  Parameters<EffectOutbox.EffectOutboxV2Shape["cancelUnsettled"]>[0],
  "threadId"
>;

export interface EventSinkV2Shape {
  readonly claudeStarts?: ReturnType<typeof makeClaudeStarts>;
  readonly wasNeverOffered?: ReturnType<typeof makeTaskStopStore>["wasNeverOffered"];
  readonly idleWorktreeAdmission?: IdleWorktreeAdmission.Store;
  readonly readDeletionWorktreeRemovalStartForTarget?: (
    threadId: ThreadId,
    target: DeletionWorktreeRemovalTargetV1,
  ) => Effect.Effect<
    { readonly start: DeletionWorktreeRemovalStartV1; readonly ordinal: number } | null,
    EventSinkV2Error
  >;
  readonly startDeletionWorktreeRemoval?: (input: DeletionAdmissionInput) => Effect.Effect<
    {
      readonly status: "start_now" | "observe_only";
      readonly start: DeletionWorktreeRemovalStartV1;
      readonly ordinal: number;
    },
    EventSinkV2Error
  >;
  readonly readDeletionWorktreeRemovalStart?: (
    effectId: string,
  ) => Effect.Effect<
    { readonly start: DeletionWorktreeRemovalStartV1; readonly ordinal: number } | null,
    EventSinkV2Error
  >;
  readonly revalidateDeletionWorktreeRemovalStart?: (
    start: DeletionWorktreeRemovalStartV1,
    ordinal: number,
    currentRules?: DeletionPolicyRead,
    currentLive?: DeletionLiveRead,
  ) => Effect.Effect<void, EventSinkV2Error>;
  readonly checkRetainedDeletionWorktreeRemovalStart?: (
    start: DeletionWorktreeRemovalStartV1,
    ordinal: number,
    currentRules?: DeletionPolicyRead,
    currentLive?: DeletionLiveRead,
  ) => Effect.Effect<void, EventSinkV2Error>;
  readonly qualifyDeletionWorktreeRemovalObservation?: (
    observation: DeletionWorktreeRemovalObservationV1,
  ) => Effect.Effect<void, EventSinkV2Error>;
  readonly reviewImportedHistory?: (
    input: Parameters<typeof ImportedChoice.reviewImportedHistory>[0],
  ) => Effect.Effect<
    import("@t3tools/contracts/jones/importedHistory").ImportedHistoryReview,
    EventSinkV2Error
  >;
  readonly readImportedHistoryChoice?: (
    input: Parameters<typeof ImportedChoice.readImportedHistoryChoice>[0],
  ) => Effect.Effect<
    import("@t3tools/contracts/jones/importedHistory").ImportedHistoryOutcome | null,
    EventSinkV2Error
  >;
  readonly assertImportedHistoryStartAllowed?: (
    input: Parameters<typeof ImportedChoice.claimImportedHistoryStart>[0],
  ) => Effect.Effect<void, EventSinkV2Error>;
  readonly readStoppedRuntime: (
    provider: OrchestrationV2ProviderThread,
  ) => Effect.Effect<
    import("@t3tools/contracts/jones/providerRuntimeIdentity").ProviderRuntimeBinding | null,
    EventSinkV2Error
  >;
  readonly hasStoppedRuntime: (
    binding: import("@t3tools/contracts/jones/providerRuntimeIdentity").ProviderRuntimeBinding,
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly hasAttributedRuntimeStop: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly supersededTerminalTrace: ReturnType<typeof SupersededTerminalTrace.make>;
  readonly writeHistoricalTerminal: (
    input: HistoricalTerminalHistory.HistoricalTerminalInput,
  ) => Effect.Effect<
    {
      readonly handled: boolean;
      readonly persisted?: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Items that are not provider snapshots, such as a consumer's own control items, never batch. */
  readonly assertRuntimeStopStartAllowed: (
    input: Parameters<
      ReturnType<typeof RuntimeStop.makeRuntimeStopMethods>["assertStartAllowed"]
    >[0],
  ) => Effect.Effect<void, EventSinkV2Error>;
  readonly readRuntimeStop: (
    commandId: CommandId,
  ) => Effect.Effect<
    Effect.Success<ReturnType<ReturnType<typeof RuntimeStop.makeRuntimeStopMethods>["readState"]>>,
    EventSinkV2Error
  >;
  readonly startRuntimeStop: (
    commandId: CommandId,
    target: import("@t3tools/contracts/jones/runtimeStop").CurrentRuntimeStopTarget,
    revalidate: Effect.Effect<void, RuntimeStop.RuntimeStopError>,
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly completeRuntimeStop: (
    commandId: CommandId,
    result: "stopped" | "unknown",
  ) => Effect.Effect<void, EventSinkV2Error>;
  readonly consumeProviderEvents: <A extends { readonly type: string }, E, R, E2, R2>(
    source: Stream.Stream<A, E, R>,
    process: (event: A) => Effect.Effect<void, E2, R2>,
    after: Effect.Effect<boolean, E2, R2>,
    canBatch: Effect.Effect<boolean, never, R2> | ((event: A) => Effect.Effect<boolean, never, R2>),
    priority?: ProviderCommitBatch.StreamPriority,
  ) => Effect.Effect<
    void,
    E | E2 | ProviderCommitBatch.CommitBatchError | Schema.SchemaError,
    R | R2
  >;

  /**
   * Publish a provider batch after its transaction commits. With a follow-up,
   * run the first effect as SQL-only work and defer publications from the follow-up.
   */
  readonly withProviderBatch: <A, E, R, E2 = never, R2 = never>(
    effect: Effect.Effect<A, E, R>,
    writeAfter?: (result: A) => Effect.Effect<void, E2, R2> | undefined,
  ) => Effect.Effect<A, E | E2 | EventSinkV2Error, R | R2>;

  readonly write: (
    input: RuntimeWriteContext & {
      readonly skipUnchangedNode?: boolean;
      /** Every event was just decoded with the domain schema, so the store may skip encoding it again. */
      readonly decoded?: boolean;
      readonly startRefusalHold?: HoldReservation;
      /** Return no events if another thread owns this native session at commit time. */
      readonly unlessNativeThreadOwned?: Pick<
        OrchestrationV2ProviderThread,
        "driver" | "providerInstanceId" | "appThreadId" | "nativeThreadRef"
      >;
      readonly releasedRequestSession?: ProviderSessionId;
      readonly guardPendingRequestCancellations?: boolean;
      readonly commandId?: CommandId;
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly onlyIf?: Effect.Effect<boolean>;
      readonly moveTurnItemToEnd?: OrchestrationV2TurnItem["id"];
      /** Superseded provider-session.updated sequences deleted in the same transaction after insert. */
      readonly replaceProviderSessionSequences?: ReadonlyArray<number>;
    },
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeWithEffects: (
    input: RuntimeWriteContext & {
      readonly startRefusalHold?: HoldReservation;
      readonly queueHold?: QueueHoldIntent;
      readonly queueAdvanceRevalidate?: Effect.Effect<void, EventSinkWriteError>;
      /** Record acceptance of an internal queue promotion in its event and outbox transaction. */
      readonly queuePromotion?: {
        readonly commandId: CommandId;
        readonly threadId: ThreadId;
        readonly runId: RunId;
      };
      /**
       * Rebuilds each run.updated from the stored row with only its delegatedCompletion replaced.
       * The batch must not also change that run's lifecycle.
       */
      readonly updateDelegatedCompletionOnly?: boolean;
      /** Each provider-thread.updated keeps the stored row's contextUsage. */
      readonly keepStoredContextUsage?: boolean;
      readonly wakeDeliveryStillCurrent?: Effect.Effect<boolean, EventSinkWriteError>;
      readonly unlessNativeThreadOwned?: Pick<
        OrchestrationV2ProviderThread,
        "driver" | "providerInstanceId" | "appThreadId" | "nativeThreadRef"
      >;
      readonly releasedRequestSession?: ProviderSessionId;
      readonly guardPendingRequestCancellations?: boolean;
      readonly commandId?: CommandId;
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
      readonly onlyIf?: Effect.Effect<boolean>;
    },
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeIfRunCurrent: (
    input: RuntimeWriteContext & {
      readonly startRefusalReason?: RefusalReason;
      readonly unofferedClaudeTurnId?: ProviderTurnId;
      readonly refusedBeforePrompt?: true;
      readonly deferRecoveryFailureForAncestorStop?: true;
      /** Jones: commit only while the thread still records this checkout; the events must bind it. */
      readonly checkoutRecreation?: ExpectedCheckout;
      readonly guardPendingRequestCancellations?: boolean;
      readonly commandId?: CommandId;
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly activeAttemptId: RunAttemptId;
      readonly expectedStatus: OrchestrationV2Run["status"];
      /** A starting run may own a reservation while the app thread still points to its predecessor. */
      readonly expectedProviderThreadId?: ProviderThreadId;
      /** Also refuse while this run interrupt request is stored without its result. */
      readonly unlessInterruptRequested?: {
        readonly requestId: OrchestrationV2TurnItem["id"];
        readonly resultId: OrchestrationV2TurnItem["id"];
      };
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
      readonly cancelUnsettledEffects?: EffectCancellation;
      /**
       * The roster the provider loaded this thread with, for a write in "starting". What the load
       * added or dropped is applied to the stored roster; without it the stored roster stays.
       */
      readonly loadedFromBackgroundTasks?: OrchestrationV2ProviderThread["pendingBackgroundTasks"];
      /** Like writeWithEffects' keepStoredContextUsage. */
      readonly keepStoredContextUsage?: boolean;
      /** Leaves out each provider-turn.updated whose stored turn has already ended. */
      readonly keepEndedProviderTurns?: boolean;
      /** Let pending completions settle, then refuse unless each turn is still cancelled or interrupted. */
      readonly whileProviderTurnsStopped?: ReadonlyArray<ProviderTurnId>;
      /** Jones: why this write holds queued runs. */
      readonly queueHold?: QueueHoldIntent;
    },
  ) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /**
   * Commits only if the expected attempt and ordinal still own the provider thread, protecting newer attempts.
   * Until a newer run that claimed the thread has a provider turn, only the older run hears about
   * background work, so its roster still commits, onto the newer run's row.
   */
  readonly writeIfProviderThreadOwner: (
    input: RuntimeWriteContext & {
      readonly guardPendingRequestCancellations?: boolean;
      readonly skipUnchangedNode?: boolean;
      readonly commandId?: CommandId;
      readonly providerThreadId: ProviderThreadId;
      readonly runId: RunId;
      readonly activeAttemptId: RunAttemptId;
      readonly expectedLastRunOrdinal: number;
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    },
  ) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Compare the full row with missing defaults filled in. Some writers do not advance updatedAt. */
  readonly writeIfProviderThreadUnchanged: (input: {
    readonly expected: OrchestrationV2ProviderThread;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored turn item still equals expected. */
  readonly writeIfTurnItemUnchanged: (input: {
    readonly expected: OrchestrationV2TurnItem;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored subagent still equals expected. */
  readonly writeIfSubagentUnchanged: (input: {
    readonly expected: OrchestrationV2Subagent;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  readonly commitCommand: (input: {
    readonly legacyBootstrap?: LegacyDecision.LegacyCommitContext;
    readonly idleWorktreeAdmission?: IdleWorktreeAdmission.Intent | undefined;
    readonly taskContinuation?: TaskContinuationCommitContext | undefined;
    readonly providerConversationReselection?: ProviderConversationReselectionCommitContext;
    readonly importedHistory?: ImportedChoice.ImportedHistoryContext;
    readonly ordinaryCheckoutCommand?: CheckoutIntent.IntentCommand;
    readonly ordinaryCheckout?: CheckoutCommit.PreparationContext & {
      readonly prepared?: CheckoutIntent.PreparedIntent;
    };
    readonly nativeCreation?: {
      readonly claimId: string;
      readonly command: import("@t3tools/contracts/orchestrationV2").OrchestrationV2Command;
    };
    readonly selfSettlementRevalidate?: Effect.Effect<void, unknown>;
    readonly selfSettlementProjectRemaining?: SelfSettlementProjectRemaining;
    readonly remoteSend?: RemoteSendReceipts.SendCommitContext;
    readonly runtimeStop?: RuntimeStop.RuntimeStopCommitContext;
    readonly queuedActionBasis?: QueuedAction.Basis;
    readonly scopedStopSequence?: number;
    readonly scopedStop?: TaskStopCommit;
    readonly usageLimitContinuation?: {
      readonly runId: RunId;
      readonly requestId: CommandId | undefined;
    };
    readonly usageLimitClaim?: UsageLimitClaim;
    readonly automaticSettlement?: true;
    readonly pullRequestSettlement?: PullRequestSettlement;
    readonly usageLimitChoice?: true;
    readonly queueAdvanceRevalidate?: Effect.Effect<void, EventSinkWriteError>;
    readonly steerFollowUpOfRunId?: RunId;
    readonly resultRequest?: OpenRequest;
    readonly dependencyWake?: WakeCommit;
    readonly dispatcherRotation?: RotationCommitInput;
    readonly threadTitle?: ThreadTitleCommitContext;
    readonly codexFailover?: CodexFailoverCommitContext;
    readonly threadSelfConfiguration?: ThreadSelfConfigurationCommitContext;
    readonly ownerSelection?: ModelSelection | undefined;
    readonly autoAccountBinding?: AccountBinding;
    readonly accountLaunchWorkspace?: AutoLaunchWorkspace;
    readonly autoLaunch?: AutoLaunchCommit;
    readonly settlementRestore?: { readonly settleCommandId: CommandId };
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
    readonly cancelUnsettledEffects?: EffectCancellation;
    /** Like writeWithEffects' updateDelegatedCompletionOnly, for this run's run.updated only. */
    readonly updateDelegatedCompletionOnlyRunId?: RunId;
    readonly wakeDeliveryStillCurrent?: Effect.Effect<boolean, EventSinkWriteError>;
    readonly questionAnswer?: QuestionAnswerBinding;
  }) => Effect.Effect<
    {
      readonly receipt: CommandReceiptStore.CommandReceiptV2;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
      readonly committed: boolean;
      readonly cancelledEffectCount: number;
    },
    EventSinkV2Error
  >;
  readonly commitLegacyPreflight: (input: {
    readonly commandId: CommandId;
    readonly event: OrchestrationV2PrivateEvent;
  }) => Effect.Effect<
    { readonly committed: boolean; readonly receipt: LegacyPreflightReceipt },
    EventSinkV2Error
  >;
  readonly readLegacyPreflight: (commandId: CommandId) => Effect.Effect<
    Option.Option<{
      readonly receipt: LegacyPreflightReceipt;
      readonly event: OrchestrationV2PrivateEvent;
    }>,
    EventSinkV2Error
  >;
  readonly readLifecycleByCommandId: (input: {
    readonly commandId: CommandId;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
  readonly commitRejectedCommand: (input: {
    readonly remoteRejection?: RemoteSendReceipts.RejectionContext;
    readonly legacyGuardRejection?: {
      readonly rejection: DispatchGuardRejected;
      readonly events: readonly OrchestrationV2DomainEvent[];
      readonly context: LegacyDecision.LegacyCommitContext;
    };
    readonly autoAccountBinding?: AccountBinding;
    readonly autoLaunch?: AutoLaunchCommit;
    readonly keyedLaunchFence?: true;

    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<CommandReceiptStore.CommandReceiptV2, EventSinkV2Error>;
  readonly commitProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly event: UnsequencedProjectEvent;
    /** Runs before a new command commits, outside the transaction; a failure commits nothing. */
    readonly beforeCommit?: Effect.Effect<void, unknown>;
  }) => Effect.Effect<
    { readonly receipt: CommandReceiptStore.ProjectCommandReceiptV2; readonly committed: boolean },
    EventSinkV2Error
  >;
  readonly commitRejectedProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<CommandReceiptStore.ProjectCommandReceiptV2, EventSinkV2Error>;
  readonly stream: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    /** Ends at this sequence instead of following live events. */
    readonly throughSequence?: number;
    /** Bound RPC subscribers; internal workers must not drop their subscription under load. */
    readonly bounded?: boolean;
    /** Skips streaming progress that background reactors never read. */
    readonly reactor?: ReactorEventStream;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
  readonly latestSequence: (input?: {
    readonly threadId?: ThreadId;
  }) => Effect.Effect<number, EventSinkV2Error>;
  readonly canPromoteQueuedAtToolBoundary: (input: {
    readonly threadId: ThreadId;
    readonly queuedRunId: RunId;
    readonly activeRunId: RunId;
    readonly messageId: MessageId;
    readonly boundary: OrchestrationV2StoredEvent;
    readonly runtimeMode: string;
    readonly interactionMode: string;
    readonly births?: Map<
      RunId,
      {
        readonly sequence: number;
        readonly runtimeMode: string;
        readonly interactionMode: string;
        readonly queuedToolBoundaryEligible: boolean;
      } | null
    >;
  }) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly readUnreleasedStartBirth?: (
    run: OrchestrationV2Run,
    attempt: OrchestrationV2RunAttempt,
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly readAutoAccountBinding?: (
    threadId: ThreadId,
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<string | undefined, EventSinkV2Error>;
  readonly readAutoAccountPreparationWorkspace?: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<AutoLaunchWorkspace | undefined, EventSinkV2Error>;
  readonly readAutoLaunch?: (
    commandId: CommandId,
  ) => Effect.Effect<AutoLaunchDecision | undefined, EventSinkV2Error>;
  readonly commitAutoLaunchRefusal?: (
    input: AutoLaunchCommit,
    message: string,
  ) => Effect.Effect<AutoLaunchDecision | undefined, EventSinkV2Error>;
  readonly readByCommandId: (input: {
    readonly commandId: CommandId;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
}

/**
 * `withTurnItems` drops message and node streaming updates; `lifecycle` also drops
 * turn-item updates. Both keep every other event in commit order.
 */
export type ReactorEventStream = "withTurnItems" | "lifecycle";

const reactorEventStreamIncludes = (
  reactor: ReactorEventStream,
  stored: OrchestrationV2StoredEvent,
) =>
  stored.event.type !== "message.updated" &&
  stored.event.type !== "node.updated" &&
  (reactor === "withTurnItems" || stored.event.type !== "turn-item.updated");

// Reuses the batch when nothing is skipped, the common case outside streaming.
const reactorBatch = (
  reactor: ReactorEventStream,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) =>
  events.every((stored) => reactorEventStreamIncludes(reactor, stored))
    ? events
    : events.filter((stored) => reactorEventStreamIncludes(reactor, stored));

export class EventSinkV2 extends Context.Service<EventSinkV2, EventSinkV2Shape>()(
  "t3/orchestration-v2/EventSink/EventSinkV2",
) {}

// Decode only the defaults. Decoding a stored row can discard unknown fields
// or turn a newer task kind into "background_task".
const providerThreadDefaults = Schema.decodeSync(
  OrchestrationV2ProviderThread.mapFields(
    Struct.pick(["pendingBackgroundTasks", "contextUsage", "nativeMetadata", "goal"]),
  ),
)({});

const providerThreadWithDefaults = (json: string) => ({
  ...providerThreadDefaults,
  ...(JSON.parse(json) as Record<string, unknown>),
});

const matchesProviderThreadWithDefaults = (stored: string, expected: string) => {
  try {
    return NodeUtil.isDeepStrictEqual(
      providerThreadWithDefaults(stored),
      providerThreadWithDefaults(expected),
    );
  } catch {
    return false;
  }
};

const layerBase: Layer.Layer<
  EventSinkV2,
  never,
  | CommandReceiptStore.CommandReceiptStoreV2
  | EffectOutbox.EffectOutboxV2
  | EventStore.EventStoreV2
  | ProjectionStore.ProjectionStoreV2
  | ProjectStore.ProjectStoreV2
  | SqlClient.SqlClient
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | ThreadViewers.ThreadViewers
> = Layer.effect(
  EventSinkV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const legacyStorage = LegacyStorage.make(sql);
    const validateLegacyGuard = (
      command: Parameters<Effect.Success<ReturnType<typeof makeDispatchGuard>>>[0],
    ) =>
      makeDispatchGuard().pipe(
        Effect.provideService(EventSinkV2, eventSinkService),
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projectionStore),
        Effect.flatMap((validate) => validate(command)),
      );
    const deletionAdmission = yield* makeDeletionAdmission.pipe(Effect.provide(NodePath.layer));
    const idleWorktreeAdmission = IdleWorktreeAdmission.makeIdleWorktreeAdmission(sql);
    const checkoutIntent = yield* Effect.serviceOption(CheckoutIntent.CheckoutIntent);
    const captureCommittedProvenance = yield* WorkspaceProvenance.optionalCommittedCapture;
    const provenance = yield* Effect.serviceOption(WorkspaceProvenanceStore.ProvenanceStore);
    const preparedCheckout = yield* Effect.serviceOption(PreparedStartCheckout);
    const admission = yield* Effect.serviceOption(UpdateAdmissionFence.UpdateAdmissionFence);
    if (Option.isSome(admission)) yield* admission.value.attach;
    const nativeCreation = yield* Effect.serviceOption(
      NativeCreationRepository.NativeCreationRepository,
    );
    const assertPublicNativeCommand = (commandId: CommandId) =>
      Option.isNone(nativeCreation)
        ? Effect.void
        : refusePublicNativeReservation(commandId).pipe(
            Effect.provideService(
              NativeCreationRepository.NativeCreationRepository,
              nativeCreation.value,
            ),
          );
    const captureSettlementProof = (
      receipt: CommandReceiptStore.CommandReceiptV2,
      storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
    ) =>
      receipt.commandType === "thread.settle" || receipt.commandType === "thread.unsettle"
        ? captureNativeProviderSettlementProof({
            receipt: {
              commandId: receipt.commandId,
              aggregateKind: "thread",
              aggregateId: receipt.threadId,
              commandType: receipt.commandType,
              acceptedAt: DateTime.formatIso(receipt.acceptedAt),
              resultSequence: receipt.resultSequence,
              status: receipt.status,
            },
            events: storedEvents.map((stored) => ({
              eventId: stored.event.id,
              commandId: stored.commandId,
              aggregateKind: "thread" as const,
              aggregateId: stored.event.threadId,
              sequence: stored.sequence,
              type: stored.event.type,
              occurredAt: DateTime.formatIso(stored.event.occurredAt),
              applicationEventVersion: 2,
            })),
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
        : Effect.void;
    const commandReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const questionAnswers = makeQuestionAnswerStore(sql);
    const refusedStarts = makeRefusedStarts(sql);
    const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const threadViewers = yield* ThreadViewers.ThreadViewers;
    const legacyCleanup = yield* Effect.serviceOption(LegacyCleanup.TerminalCleanupWorker);
    const historicalTerminals = yield* HistoricalTerminalHistory.make;
    const taskStops = makeTaskStopStore(sql);
    const claudeStarts = makeClaudeStarts();
    const supersededTerminalTrace = SupersededTerminalTrace.make();
    const runtimeEvidenceGuard = RuntimeEvidenceGuard.makeRuntimeEvidenceGuard(sql);
    const startRefusals = yield* Effect.serviceOption(StartRefusal.StartRefusals);
    const tables = makeJonesTablePresence(sql);
    const requestCancellations = makeCancellationStore(sql, tables);
    const usageRecovery = makeUsageLimitRecoveryTransaction(sql, projectionStore);
    const deletionWriterFence = yield* DeletionWriterFence.make;
    const importedHistoryCommit = yield* ImportedHistoryCommit.make;
    const ownerSelections = makeOwnerSelectionStore(sql, tables);
    const autoAccountBindings = makeAccountBindingStore(sql, tables);
    const assertKeyedLaunchOwner = Effect.fn("EventSink.assertKeyedLaunchOwner")(function* (input: {
      readonly commandId: CommandId;
      readonly commandType: string;
      readonly threadId?: ThreadId;
      readonly autoAccountBinding?: AccountBinding;
      readonly keyedLaunchFence?: true;
    }) {
      const claim = yield* autoAccountBindings.readKeyedLaunch(input.commandId);
      if (
        claim !== undefined &&
        (input.commandType !== "thread.create" ||
          claim.threadId !== input.threadId ||
          (input.keyedLaunchFence !== true &&
            (input.autoAccountBinding === undefined ||
              input.autoAccountBinding.instanceId !== claim.instanceId ||
              input.autoAccountBinding.digest !== claim.accountDigest)))
      )
        return yield* new EventSinkWriteError({
          commandId: input.commandId,
          eventCount: 0,
          cause: "The command belongs to a different keyed Auto launch.",
        });
    });
    const codexFailoverStore = yield* CodexFailoverStore.make;
    const dependencies = makeDependencyStore(
      sql,
      tables,
      Option.isSome(startRefusals) ? startRefusals.value.establish : undefined,
    );
    const dependencyChanges = yield* Effect.serviceOption(DependencyChanges.DependencyChanges);
    const personalWorkstreams = yield* Effect.serviceOption(
      PersonalWorkstreams.PersonalWorkstreams,
    );
    const settlementRestores = makeSettlementRestoreStore(sql, tables);
    const queueHolds = makeQueueHoldStore(sql, tables);
    const delegatedLaunchFences = makeDelegatedLaunchFences(sql);
    const remoteSendReceipts = RemoteSendReceipts.makeRemoteSendReceiptStore(sql, tables);
    const runtimeStops = RuntimeStop.makeRuntimeStopMethods(sql, tables);
    const stopError = (cause: unknown) => new EventSinkWriteError({ eventCount: 0, cause });
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const enqueueEffects = Effect.fnUntraced(function* (
      effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) {
      if (Option.isSome(admission)) yield* admission.value.admit(effects, events);
      for (const effect of effects)
        if (effect.request.type === "provider-turn.start")
          yield* runtimeStops.assertStartAllowed({
            threadId: effect.threadId,
            runId: effect.request.runId,
          });
      if (effects.length > 0) {
        yield* deletionWriterFence.assertMutation({
          threadIds: effects.map((effect) => effect.threadId),
        });
        yield* sql.batch(yield* effectOutbox.prepareEnqueue(effects));
      }
    });
    const liveEvents = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
    const liveReactorEvents: Record<
      ReactorEventStream,
      PubSub.PubSub<OrchestrationV2StoredEvent>
    > = {
      withTurnItems: yield* PubSub.unbounded<OrchestrationV2StoredEvent>(),
      lifecycle: yield* PubSub.unbounded<OrchestrationV2StoredEvent>(),
    };
    // Channels per thread, counted rather than set: a released channel can close after its replacement opens.
    const threadChannelCounts = new Map<ThreadId, number>();
    const liveEventsByThread = yield* RcMap.make({
      lookup: (threadId: ThreadId) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            threadChannelCounts.set(threadId, (threadChannelCounts.get(threadId) ?? 0) + 1);
          }).pipe(Effect.andThen(PubSub.unbounded<OrchestrationV2StoredEvent>())),
          (pubsub) =>
            Effect.sync(() => {
              const count = (threadChannelCounts.get(threadId) ?? 1) - 1;
              if (count > 0) threadChannelCounts.set(threadId, count);
              else threadChannelCounts.delete(threadId);
            }).pipe(Effect.andThen(PubSub.shutdown(pubsub))),
        ),
    });
    const liveEventsByType = new Map<
      OrchestrationV2DomainEvent["type"],
      PubSub.PubSub<OrchestrationV2StoredEvent>
    >();
    const publishLiveEvents =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2StoredEvent>) {
        if (events.length === 0) return;
        yield* PubSub.publishAll(liveEvents, events);
        const withTurnItems = reactorBatch("withTurnItems", events);
        if (withTurnItems.length > 0) {
          yield* PubSub.publishAll(liveReactorEvents.withTurnItems, withTurnItems);
          const lifecycle = reactorBatch("lifecycle", withTurnItems);
          if (lifecycle.length > 0)
            yield* PubSub.publishAll(liveReactorEvents.lifecycle, lifecycle);
        }
        for (const [type, pubsub] of liveEventsByType) {
          const matched = events.filter((stored) => stored.event.type === type);
          if (matched.length > 0) yield* PubSub.publishAll(pubsub, matched);
        }
        if (!events.some((stored) => threadChannelCounts.has(stored.event.threadId))) return;
        // Only subscribers create a channel. Borrow it for this publication if it exists.
        yield* Effect.scoped(
          Effect.gen(function* () {
            for (const [threadId, batch] of Map.groupBy(
              events,
              (stored) => stored.event.threadId,
            )) {
              if (!threadChannelCounts.has(threadId)) continue;
              const channel = yield* RcMap.getOption(liveEventsByThread, threadId);
              if (Option.isSome(channel)) yield* PubSub.publishAll(channel.value, batch);
            }
          }),
        );
      });
    // A thread's lineage never changes after creation. Knowing it lets a finished run commit without
    // a read; see prepareKnownOutcomes.
    const subagentThreads = new Map<ThreadId, boolean>();
    const rememberLineage = ({ id, lineage }: Pick<OrchestrationV2AppThread, "id" | "lineage">) => {
      const isSubagent = lineage.relationshipToParent === "subagent";
      subagentThreads.set(id, isSubagent);
      if (subagentThreads.size > 4096) {
        subagentThreads.delete(subagentThreads.keys().next().value!);
      }
      return isSubagent;
    };
    const runOutcomes = makeRunOutcomeRecorder((threadId) => {
      const known = subagentThreads.get(threadId);
      return known === undefined
        ? // One payload row; unlike the shell, it still resolves a deleted child thread.
          projectionStore.getThread(threadId).pipe(Effect.map(rememberLineage))
        : Effect.succeed(known);
    });
    // Outcomes without a read, so they can be prepared before the write starts. Undefined when a
    // finished run's lineage is unknown and has to be read inside the transaction.
    const prepareKnownOutcomes = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) {
      let unknown = false;
      const outcomes = yield* makeRunOutcomeRecorder((threadId) =>
        Effect.sync(() => {
          const created = events.find(
            (event) => event.type === "thread.created" && event.payload.id === threadId,
          );
          const known =
            created?.type === "thread.created"
              ? created.payload.lineage.relationshipToParent === "subagent"
              : subagentThreads.get(threadId);
          unknown ||= known === undefined;
          return known ?? false;
        }),
      ).prepare(events.map((event) => ({ event })));
      return unknown ? undefined : outcomes;
    });
    const linkStreamingText = makeStreamingTextLinker();
    // Recorded before publication, so an interrupted publish cannot lose a committed outcome.
    const publishStoredEvents = (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      outcomes: ReadonlyArray<RunOutcome>,
    ) =>
      runOutcomes.record(outcomes).pipe(
        Effect.andThen(
          Effect.sync(() => {
            for (const { event } of events) {
              if (event.type === "thread.created") rememberLineage(event.payload);
              // Links hold on to text, so a thread nobody is subscribed to gets none.
              if (threadChannelCounts.has(event.threadId)) linkStreamingText(event);
            }
          }),
        ),
        Effect.andThen(eventStore.publishCommitted(events)),
        Effect.andThen(publishLiveEvents(events)),
      );
    const publishWrite = Effect.fnUntraced(function* (
      effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>,
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      outcomes: ReadonlyArray<RunOutcome>,
    ) {
      if (effects.length > 0) {
        yield* effectOutbox.notifyAvailable(EffectOutbox.lanesForEffects(effects), effects.length);
      }
      yield* publishStoredEvents(events, outcomes);
    });

    // Serialize commit and publish; reordered publication makes clients drop earlier sequences.
    const publishLane = yield* Semaphore.make(1);
    const publishInOrder = <A, E, R>(
      commit: (
        takeLane: Effect.Effect<void>,
        restore: typeof Effect.interruptible,
      ) => Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
    ) =>
      Effect.uninterruptibleMask((restore) => {
        let holdsLane = false;
        const takeLane = publishLane.take(1).pipe(
          Effect.andThen(
            Effect.sync(() => {
              holdsLane = true;
            }),
          ),
          Effect.uninterruptible,
        );
        // Cancellation may roll back the transaction's work. Once it commits,
        // every subscriber must hear about it before this writer can exit.
        // Otherwise a failed child run can leave its parent's task running.
        return commit(takeLane, restore).pipe(
          Effect.tap(publish),
          Effect.ensuring(Effect.suspend(() => (holdsLane ? publishLane.release(1) : Effect.void))),
        );
      });

    // Waiting for the writer stays interruptible. Once the batch is sent it can commit, so from there
    // publication completes even if the caller was interrupted meanwhile.
    const commitAtomicAndPublish = <A, E, R>(
      commit: (batch: SqlClient.SqlClient["batch"]) => Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
    ) =>
      Effect.uninterruptibleMask((restore) => {
        let holdsLane = false;
        let committedResult: { readonly value: A } | undefined;
        const takeLane = publishLane.take(1).pipe(
          Effect.andThen(
            Effect.sync(() => {
              holdsLane = true;
            }),
          ),
          Effect.uninterruptible,
        );
        return restore(
          NodeSqliteClient.withAtomicBatches(sql, (batch) =>
            Effect.uninterruptible(
              takeLane.pipe(
                Effect.andThen(commit(batch)),
                Effect.tap((value) =>
                  sql.afterCommit(
                    Effect.sync(() => {
                      committedResult = { value };
                    }),
                  ),
                ),
              ),
            ),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.suspend(() =>
              (committedResult !== undefined ? publish(committedResult.value) : Effect.void).pipe(
                Effect.ensuring(
                  Effect.suspend(() => (holdsLane ? publishLane.release(1) : Effect.void)),
                ),
              ),
            ),
          ),
        );
      });

    // Jones: command writes keep dependency and workstream change publication, and shared
    // acceptance owns the outer local transaction when one is supplied.
    const commitThenPublishNow = <A, E, R>(
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
      local?: {
        readonly acceptance: import("../jones/ordinaryCheckout/CheckoutPreparation.ts").LocalAcceptance;
        readonly commandId: CommandId;
        readonly authorityRevision: string;
      },
      hasDeferredPublication?: () => boolean,
    ) =>
      Effect.uninterruptibleMask((restore) => {
        const changedThreadIds = new Set<ThreadId>();
        const stopWrites: Array<(committed: boolean) => void> = [];
        const alwaysShowChanged = { cleared: false };
        let dependencySequence = 0;
        let holdsLane = false;
        const takeLane = publishLane.take(1).pipe(
          Effect.andThen(
            Effect.sync(() => {
              holdsLane = true;
            }),
          ),
          Effect.uninterruptible,
        );
        // Cancellation may roll back the transaction's work. Once it commits,
        // every subscriber must hear about it before this writer can exit.
        // Otherwise a failed child run can leave its parent's task running.
        const body = restore(transaction).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provideService(ChangedThreads, changedThreadIds),
          Effect.provideService(AlwaysShowChanged, alwaysShowChanged),
          Effect.provideService(ClaudeStopWrites, stopWrites),
          Effect.tap(() =>
            changedThreadIds.size === 0
              ? Effect.void
              : dependencies.sequence.pipe(
                  Effect.tap((sequence) =>
                    Effect.sync(() => {
                      dependencySequence = sequence;
                    }),
                  ),
                ),
          ),
          Effect.tap(() =>
            hasDeferredPublication === undefined ||
            hasDeferredPublication() ||
            changedThreadIds.size > 0
              ? takeLane
              : Effect.void,
          ),
        );
        // Shared acceptance owns the outer local transaction, including sidecars.
        // Journal acknowledgement and every publication occur after its commit.
        const commit =
          local === undefined
            ? sql.withTransaction(body)
            : SharedAdmission.commitLocalAcceptance(
                local.acceptance.live,
                { receiptId: local.commandId, authorityRevision: local.authorityRevision },
                body,
              ).pipe(Effect.map(({ value }) => value));
        return commit.pipe(
          Effect.tap((committed) => {
            for (const finish of stopWrites) finish(true);
            stopWrites.length = 0;
            return publish(committed);
          }),
          Effect.tap(() =>
            changedThreadIds.size > 0 && Option.isSome(dependencyChanges)
              ? dependencyChanges.value.publish({
                  threadIds: [...changedThreadIds],
                  sequence: dependencySequence,
                })
              : Effect.void,
          ),
          Effect.tap(() =>
            alwaysShowChanged.cleared && Option.isSome(personalWorkstreams)
              ? personalWorkstreams.value.notifyChanged()
              : Effect.void,
          ),
          Effect.ensuring(
            Effect.suspend(() => {
              for (const rollback of stopWrites) rollback(false);
              return holdsLane ? publishLane.release(1) : Effect.void;
            }),
          ),
        );
      });

    // A user can answer after terminal normalization reads the pending request.
    // Recheck inside the write transaction so stale cleanup cannot erase answers.
    const guardRequestCancellations =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
        const staleRequests = new Set<RuntimeRequestId>();
        const staleNodes = new Set<NodeId>();
        for (const event of events) {
          if (event.type !== "runtime-request.updated" || event.payload.status !== "cancelled")
            continue;
          const current = yield* projectionStore.getRuntimeRequest(
            event.threadId,
            event.payload.id,
          );
          if (
            current?.status !== "pending" ||
            current.kind !== event.payload.kind ||
            current.providerTurnId !== event.payload.providerTurnId ||
            current.responseCapability.type === "message"
          ) {
            staleRequests.add(event.payload.id);
            staleNodes.add(event.payload.nodeId);
          }
        }
        return events.filter((event) => {
          switch (event.type) {
            case "runtime-request.updated":
              return event.payload.status !== "cancelled" || !staleRequests.has(event.payload.id);
            case "node.updated":
              return event.payload.status !== "cancelled" || !staleNodes.has(event.payload.id);
            case "turn-item.updated":
              return (
                (event.payload.type !== "user_input_request" &&
                  event.payload.type !== "approval_request") ||
                event.payload.status !== "cancelled" ||
                !staleRequests.has(event.payload.requestId)
              );
            default:
              return true;
          }
        });
      });

    const guardReleasedRequests = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      sessionId: ProviderSessionId,
    ) {
      const staleRequests = new Set<RuntimeRequestId>();
      const staleNodes = new Set<NodeId>();
      for (const event of events) {
        if (
          event.type !== "runtime-request.updated" ||
          event.payload.responseCapability.type !== "not_resumable"
        )
          continue;
        const current = yield* projectionStore.getRuntimeRequest(event.threadId, event.payload.id);
        if (
          current?.status !== "pending" ||
          current.responseCapability.type !== "live" ||
          current.responseCapability.providerSessionId !== sessionId ||
          current.providerTurnId !== event.payload.providerTurnId ||
          current.nodeId !== event.payload.nodeId
        ) {
          staleRequests.add(event.payload.id);
          staleNodes.add(event.payload.nodeId);
        }
      }
      return events.filter((event) => {
        if (event.type === "runtime-request.updated") return !staleRequests.has(event.payload.id);
        if (event.type === "node.updated") return !staleNodes.has(event.payload.id);
        return (
          event.type !== "turn-item.updated" ||
          (event.payload.type !== "approval_request" &&
            event.payload.type !== "user_input_request") ||
          !staleRequests.has(event.payload.requestId)
        );
      });
    });

    const guardRuntimeIdentity = Effect.fn("EventSink.guardRuntimeIdentity")(function* (
      input: Pick<
        Parameters<EventSinkV2Shape["write"]>[0],
        | "events"
        | "historicalTerminal"
        | "keepCursorBackgroundRoster"
        | "runtimeEvidence"
        | "runtimeIdentityObservation"
        | "runtimeIdentityBoundary"
        | "runtimeIdentityRequest"
        | "runtimeIdentityPreviousRequest"
      > & {
        readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
        readonly settleRunOnLostRuntimeEvidence?: boolean;
      },
    ) {
      if (input.historicalTerminal !== undefined) {
        if (
          input.runtimeIdentityBoundary !== undefined ||
          input.runtimeIdentityObservation !== undefined ||
          input.runtimeIdentityRequest !== undefined ||
          input.runtimeIdentityPreviousRequest !== undefined ||
          (input.effects?.length ?? 0) > 0
        )
          return null;
        const historical = yield* historicalTerminals.select(input.historicalTerminal);
        if (HistoricalTerminalHistory.isHistoricalTerminalRejection(historical)) {
          yield* SupersededTerminalTrace.recordTerminalRejection(
            supersededTerminalTrace,
            input.historicalTerminal.event,
            historical.reason,
          );
          return null;
        }
        if (historical !== "ordinary") {
          yield* taskStops.recordHistoricalTerminal(historical, input.historicalTerminal.event);
          return [historical];
        }
      }
      const capture = input.runtimeEvidence;
      const update = input.events.find((event) => event.type === "provider-thread.updated");
      if (input.runtimeIdentityBoundary !== undefined) {
        if (update?.type !== "provider-thread.updated") return null;
        const records = yield* projectionStore.getThreadRecords(
          update.threadId,
          ["providerThreads"],
          { providerThreadIds: [update.payload.id] },
        );
        const current =
          records.providerThreads.find((thread) => thread.id === update.payload.id) ?? null;
        const expectedIdentity = input.runtimeIdentityBoundary.expectedProviderThreadIdentity;
        if (
          expectedIdentity !== undefined &&
          (expectedIdentity.id !== update.payload.id ||
            expectedIdentity.appThreadId !== update.threadId ||
            current === null ||
            current.id !== expectedIdentity.id ||
            current.appThreadId !== expectedIdentity.appThreadId ||
            current.driver !== expectedIdentity.driver ||
            current.providerInstanceId !== expectedIdentity.providerInstanceId ||
            current.providerSessionId !== expectedIdentity.providerSessionId ||
            (current.nativeThreadRef === null || expectedIdentity.nativeThreadRef === null
              ? current.nativeThreadRef !== expectedIdentity.nativeThreadRef
              : !Schema.toEquivalence(OrchestrationV2ProviderRef)(
                  current.nativeThreadRef,
                  expectedIdentity.nativeThreadRef,
                )))
        )
          return null;
        if (
          (input.runtimeIdentityBoundary.expectedActiveProviderThreadId !== undefined &&
            (input.runtimeIdentityBoundary.expectedActiveProviderThreadId !== update.payload.id ||
              records.thread.activeProviderThreadId !==
                input.runtimeIdentityBoundary.expectedActiveProviderThreadId)) ||
          (capture !== undefined &&
            RuntimeEvidenceGuard.runtimeEvidenceMismatch(current, capture) !== undefined) ||
          (current?.runtimeIdentity?.runtimeGeneration ?? null) !==
            input.runtimeIdentityBoundary.expectedGeneration ||
          (current !== null &&
            (current.appThreadId !== update.payload.appThreadId ||
              current.providerInstanceId !== update.payload.providerInstanceId ||
              current.driver !== update.payload.driver))
        )
          return null;
        return input.events.map((event) => {
          if (event.type !== "provider-thread.updated" || event.payload.id !== update.payload.id) {
            return event;
          }
          // Preserve stored background-task rosters when publishing a runtime identity boundary
          // so work that ended while the thread loaded is never reinstated by a stale snapshot.
          const {
            pendingBackgroundTasks: _staleTasks,
            unconfirmedBackgroundTasks: _staleUnconfirmed,
            ...payloadWithoutRoster
          } = event.payload;
          const preservedRoster =
            current === null
              ? {
                  ...(event.payload.pendingBackgroundTasks === undefined
                    ? {}
                    : { pendingBackgroundTasks: event.payload.pendingBackgroundTasks }),
                  ...(event.payload.unconfirmedBackgroundTasks === undefined
                    ? {}
                    : { unconfirmedBackgroundTasks: event.payload.unconfirmedBackgroundTasks }),
                }
              : {
                  ...(current.pendingBackgroundTasks === undefined
                    ? {}
                    : { pendingBackgroundTasks: current.pendingBackgroundTasks }),
                  ...(current.unconfirmedBackgroundTasks === undefined
                    ? {}
                    : { unconfirmedBackgroundTasks: current.unconfirmedBackgroundTasks }),
                };
          return {
            ...event,
            payload: {
              ...payloadWithoutRoster,
              ...preservedRoster,
              runtimeIdentity:
                event.payload.runtimeIdentity === undefined
                  ? undefined
                  : {
                      ...event.payload.runtimeIdentity,
                      evidenceRevision: (current?.runtimeIdentity?.evidenceRevision ?? 0) + 1,
                    },
            },
          };
        });
      }
      if (capture === undefined)
        return yield* runtimeEvidenceGuard.retainStoredIdentity(
          input.events,
          input.keepCursorBackgroundRoster,
        );
      const current =
        (yield* projectionStore.getThreadRecords(capture.threadId, ["providerThreads"], {
          providerThreadIds: [capture.providerThreadId],
        })).providerThreads.find((thread) => thread.id === capture.providerThreadId) ?? null;
      const mismatch = RuntimeEvidenceGuard.runtimeEvidenceMismatch(current, capture);
      if (mismatch !== undefined || current === null)
        return yield* runtimeEvidenceGuard.rejected({
          capture,
          current,
          reason: mismatch ?? "provider_thread_missing",
          events: input.events,
          keepCursorRoster: input.keepCursorBackgroundRoster === true,
          settleRunOnLostEvidence:
            input.settleRunOnLostRuntimeEvidence === true &&
            input.runtimeIdentityRequest === undefined &&
            input.runtimeIdentityObservation === undefined,
        });
      const identity = current.runtimeIdentity!;
      if (
        input.runtimeIdentityRequest !== undefined &&
        capture.evidenceRevision !== identity.evidenceRevision
      ) {
        const previous = input.runtimeIdentityPreviousRequest;
        if (
          previous === undefined ||
          identity.requested.providerInstanceId !== previous.providerInstanceId ||
          identity.requested.providerDriver !== previous.providerDriver ||
          identity.requested.model !== previous.model ||
          identity.requested.serviceTier !== previous.serviceTier
        ) {
          yield* runtimeEvidenceGuard.reportRejection({
            capture,
            reason: "requested_identity_changed",
            events: input.events,
          });
          return null;
        }
      }
      if (input.runtimeIdentityObservation !== undefined) {
        const requested = input.runtimeIdentityObservation;
        if (
          identity.requested.providerInstanceId !== requested.providerInstanceId ||
          identity.requested.providerDriver !== requested.providerDriver ||
          identity.requested.model !== requested.model ||
          identity.requested.serviceTier !== requested.serviceTier ||
          identity.evidenceRevision !== capture.evidenceRevision
        ) {
          yield* runtimeEvidenceGuard.reportRejection({
            capture,
            reason: "observation_stale",
            events: input.events,
          });
          return null;
        }
      }
      return input.events.map((event) =>
        event.type === "provider-thread.updated" && event.payload.id === current.id
          ? {
              ...event,
              payload: {
                ...(input.keepCursorBackgroundRoster
                  ? RuntimeEvidenceGuard.retainCursorBackgroundRoster(current, event.payload)
                  : event.payload),
                runtimeIdentity:
                  input.runtimeIdentityObservation === undefined
                    ? input.runtimeIdentityRequest === undefined
                      ? identity
                      : {
                          ...identityForRequest(input.runtimeIdentityRequest, identity),
                          evidenceRevision: (identity.evidenceRevision ?? 0) + 1,
                        }
                    : {
                        ...identity,
                        observed: event.payload.runtimeIdentity!.observed,
                        evidenceRevision: (identity.evidenceRevision ?? 0) + 1,
                      },
              },
            }
          : event,
      );
    });

    // Compare inside the guarded writer transaction, after runtime evidence validation.
    const filterUnchangedProviderNodes = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) {
      const changed: Array<OrchestrationV2DomainEvent> = [];
      for (const event of events) {
        if (event.type !== "node.updated" || !(yield* projectionStore.isNodeStored(event.payload)))
          changed.push(event);
      }
      return changed;
    });

    // Live adapters report a resolved question from their own pending copy, which
    // never carries the user's answer. Keep the answer the orchestrator recorded.
    const decodeStoredAnswers = Schema.decodeUnknownEffect(
      Schema.fromJsonString(ProviderUserInputAnswers),
    );
    // The enclosing write span already traces this projection bookkeeping.
    const keepRecordedAnswer = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (
        event.type === "runtime-request.updated" &&
        event.payload.kind === "user_input" &&
        event.payload.answers === undefined
      ) {
        const rows = yield* sql<{ readonly answers: string | null }>`
          SELECT json_extract(payload_json, '$.answers') AS answers
          FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${event.threadId} AND runtime_request_id = ${event.payload.id}
        `;
        const stored = rows[0]?.answers;
        if (stored != null) {
          const answers = yield* decodeStoredAnswers(stored);
          return { ...event, payload: { ...event.payload, answers } };
        }
      }
      if (
        event.type === "turn-item.updated" &&
        event.payload.type === "user_input_request" &&
        event.payload.questionAnswer === undefined
      ) {
        const current = yield* projectionStore.getTurnItem({
          threadId: event.payload.threadId,
          itemId: event.payload.id,
        });
        if (
          current?.type === "user_input_request" &&
          current.questionAnswer?.requestId === event.payload.requestId
        ) {
          return {
            ...event,
            payload: { ...event.payload, questionAnswer: current.questionAnswer },
          };
        }
      }
      return event;
    });

    // Some agents report usage after their turn settles. The adapter publishes that report
    // session-scoped, so it is stored while the run's own older snapshots of the thread are
    // still queued. A run's snapshot never replaces usage stored from a newer report.
    const decodeStoredContextUsage = Schema.decodeUnknownEffect(
      Schema.fromJsonString(ThreadTokenUsageSnapshot),
    );
    const decodeStoredDeliveredInstructions = Schema.decodeUnknownEffect(
      Schema.fromJsonString(
        OrchestrationV2ProviderThreadNativeMetadata.fields.deliveredInstructions,
      ),
    );
    // The enclosing write span already traces this projection bookkeeping.
    const keepNewerContextUsage = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
      keepStored: boolean,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (event.type !== "provider-thread.updated" || (!keepStored && event.runId == null)) {
        return event;
      }
      const rows = yield* sql<{
        readonly context_usage: string | null;
        readonly delivered_instructions: string | null;
        readonly updated_at: string | null;
      }>`
        SELECT
          json_extract(payload_json, '$.contextUsage') AS context_usage,
          json_extract(payload_json, '$.nativeMetadata.deliveredInstructions')
            AS delivered_instructions,
          json_extract(payload_json, '$.updatedAt') AS updated_at
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${event.payload.id}
        LIMIT 1
      `;
      const stored = rows[0];
      if (stored === undefined) return event;
      const storedUpdatedAt =
        stored.updated_at === null ? null : DateTime.makeUnsafe(stored.updated_at);
      const olderSnapshot =
        storedUpdatedAt !== null &&
        DateTime.isGreaterThan(storedUpdatedAt, event.payload.updatedAt);
      if (!keepStored && !olderSnapshot) return event;
      const contextUsage =
        stored.context_usage === null
          ? null
          : yield* decodeStoredContextUsage(stored.context_usage);
      const { deliveredInstructions: snapshotInstructions, ...nativeMetadata } =
        event.payload.nativeMetadata ?? {};
      // A compaction reported after the turn settled drops this record; an older one must not return.
      const deliveredInstructions =
        stored.delivered_instructions === null
          ? undefined
          : yield* decodeStoredDeliveredInstructions(stored.delivered_instructions);
      return {
        ...event,
        payload: {
          ...event.payload,
          contextUsage,
          ...(snapshotInstructions === undefined && deliveredInstructions === undefined
            ? {}
            : {
                nativeMetadata: {
                  ...nativeMetadata,
                  ...(deliveredInstructions === undefined ? {} : { deliveredInstructions }),
                },
              }),
          // Keep the stored report's time, or the next older snapshot would look newer.
          ...(olderSnapshot && storedUpdatedAt !== null ? { updatedAt: storedUpdatedAt } : {}),
        },
      };
    });

    const readStoredProviderThread = Effect.fnUntraced(function* (id: ProviderThreadId) {
      const rows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${id}
        LIMIT 1
      `;
      return rows[0] === undefined
        ? undefined
        : yield* ProjectionStore.decodeProviderThreadPayload(rows[0].payload_json);
    });

    const decodeStoredGoal = Schema.decodeUnknownEffect(
      Schema.fromJsonString(OrchestrationV2ProviderGoal),
    );
    // Stop settles from a snapshot it read before the agent's goal change was stored. Only the
    // agent knows whether its goal survives Stop, so the stored goal wins.
    const keepStoredGoal = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (event.type !== "provider-thread.updated" || event.payload.goal == null) return event;
      const rows = yield* sql<{ readonly goal: string | null }>`
        SELECT json_extract(payload_json, '$.goal') AS goal
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${event.payload.id}
        LIMIT 1
      `;
      const stored = rows[0];
      if (stored === undefined) return event;
      const goal = stored.goal === null ? null : yield* decodeStoredGoal(stored.goal);
      return { ...event, payload: { ...event.payload, goal } };
    });

    // Before a run's turn starts, an older run can still store the roster, so the snapshot that
    // the starting run read earlier must not put ended work back.
    const keepStoredBackgroundTasks = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
      loadedFrom: OrchestrationV2ProviderThread["pendingBackgroundTasks"],
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (event.type !== "provider-thread.updated") return event;
      const loaded = event.payload.pendingBackgroundTasks ?? [];
      const stored = yield* readStoredProviderThread(event.payload.id);
      if (stored === undefined) return event;
      const storedTasks = stored.pendingBackgroundTasks ?? [];
      if (loaded.length === 0 && storedTasks.length === 0) return event;
      const idsOf = (tasks: typeof loaded) => new Set(tasks.map((task) => task.taskId));
      const before = idsOf(loadedFrom ?? loaded);
      const loadedIds = idsOf(loaded);
      const storedIds = idsOf(storedTasks);
      return {
        ...event,
        payload: {
          ...event.payload,
          pendingBackgroundTasks: [
            ...storedTasks.filter((task) => !before.has(task.taskId) || loadedIds.has(task.taskId)),
            ...loaded.filter((task) => !before.has(task.taskId) && !storedIds.has(task.taskId)),
          ],
        },
      };
    });

    const isStoredProviderTurnEnded = Effect.fnUntraced(function* (id: ProviderTurnId) {
      const rows = yield* sql<{ readonly status: string }>`
        SELECT status
        FROM orchestration_v2_projection_provider_turns
        WHERE provider_turn_id = ${id}
          AND status NOT IN ('pending', 'running')
        LIMIT 1
      `;
      return rows.length > 0;
    });

    const runOrdinalsIn = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      new Map(
        events.flatMap((event) =>
          event.type === "run.created" || event.type === "run.updated"
            ? [[event.payload.id, event.payload.ordinal] as const]
            : [],
        ),
      );

    const normalizeEvents = (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      moveTurnItemToEnd?: OrchestrationV2TurnItem["id"],
      keepStoredContextUsage = false,
    ) => {
      const runOrdinals = runOrdinalsIn(events);
      return Effect.forEach(
        events,
        (input) =>
          Effect.gen(function* (): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
            const event = yield* keepNewerContextUsage(
              yield* keepRecordedAnswer(input),
              keepStoredContextUsage,
            );
            if (event.type !== "turn-item.updated") return event;
            const payload = yield* turnItemPositions.normalize(
              event.payload,
              event.payload.runId === null ? undefined : runOrdinals.get(event.payload.runId),
              event.payload.id === moveTurnItemToEnd,
            );
            return { ...event, payload };
          }),
        { concurrency: 1 },
      );
    };

    const applyStoredEvents =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (
        storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
        origin?: QueueHoldOrigin,
      ) {
        for (const { event } of storedEvents) {
          if (event.type === "provider-session.attached")
            yield* validateRuntimeUseAttachmentPublication(event.threadId, event.payload.id).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );
        }
        yield* RetirementEvents.events(
          sql,
          storedEvents.map((stored) => stored.event),
        );
        yield* clearAlwaysShowForEvents(
          sql,
          tables,
          storedEvents.map((stored) => stored.event),
        );
        yield* settlementRestores.capture(storedEvents, projectionStore.getThread);
        yield* projectionStore.applyStoredEvents(storedEvents);
        yield* usageRecovery.events(storedEvents);
        for (const { event } of storedEvents) {
          if (event.type !== "provider-thread.updated" || event.payload.driver !== "cursor")
            continue;
          const shellStops = yield* taskStops.captureLateShellStops(event);
          if (shellStops.length > 0) yield* enqueueEffects(shellStops, [event]);
        }
        if (Option.isSome(provenance))
          yield* provenance.value
            .events(storedEvents.map((stored) => stored.event))
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Workspace provenance facts held", { reason: cause.reason }),
              ),
            );
        if (Option.isSome(startRefusals)) {
          for (const stored of storedEvents) {
            const event = stored.event;
            if (
              (event.type !== "run.created" && event.type !== "run.updated") ||
              event.payload.activeAttemptId === null ||
              (event.payload.status !== "starting" && event.payload.status !== "preparing")
            )
              continue;
            const message = yield* projectionStore.getRunMessage(event.threadId, event.payload.id);
            if (message?.delegatedCompletion !== undefined)
              yield* startRefusals.value.establish(
                {
                  threadId: event.threadId,
                  runId: event.payload.id,
                  attemptId: event.payload.activeAttemptId,
                },
                "delegated_completion",
                stored.sequence,
              );
          }
          yield* startRefusals.value.events(storedEvents);
        }
        yield* dependencies.wakes.events(storedEvents);
        yield* acceptDependencyEvents(
          dependencies,
          storedEvents.map((stored) => stored.event),
        );
        yield* acceptQueueHoldEvents(
          queueHolds,
          storedEvents.map((stored) => stored.event),
          origin,
        );
        // Read lineage here, on the connection this transaction holds; see makeRunOutcomeRecorder.
        return yield* runOutcomes.prepare(storedEvents);
      });

    // Only standalone, unbound provider snapshots and completed run imports have no
    // Jones lifecycle side effects. New options and effect kinds take the guarded path.
    const canPrepare = (input: {
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
    }) =>
      Option.isNone(checkoutIntent) &&
      Option.isNone(preparedCheckout) &&
      Option.isNone(provenance) &&
      Option.isNone(startRefusals) &&
      Option.isNone(admission) &&
      Option.isNone(nativeCreation) &&
      input.effects.every(
        ({ request, nativeCreationExecutionReference }) =>
          nativeCreationExecutionReference === undefined &&
          (request.type === "preview.cleanup" ||
            (request.type === "terminal.cleanup" && request.legacyOwnedControl === undefined)),
      ) &&
      input.events.every(
        (event) =>
          (event.type === "provider-thread.updated" &&
            event.payload.driver !== "cursor" &&
            event.payload.runtimeIdentity === undefined &&
            event.payload.providerSessionId === null &&
            event.payload.nativeThreadRef === null &&
            event.payload.goal == null) ||
          (event.type === "run.created" &&
            event.payload.status === "completed" &&
            !("legacyReleaseDecision" in event.payload) &&
            !("legacyPreparationFailureDecision" in event.payload) &&
            event.payload.activeAttemptId === null &&
            event.payload.queueHeld !== true &&
            event.payload.delegatedCompletion === undefined),
      );

    // A guard deliberately aborts the batch before its first mutation. Re-evaluate
    // through the normal transaction for the exact reservation or identity check.
    const needsGuardedWrite = (error: unknown) => {
      if (!SqlError.isSqlError(error)) return false;
      const message = (error.reason.cause as { message?: unknown } | undefined)?.message;
      return (
        message === "malformed JSON" ||
        (typeof message === "string" && message.startsWith("no such table: jones_"))
      );
    };

    // The events for which keepRecordedAnswer or keepNewerContextUsage reads a stored row.
    const normalizationReadsStoredRow = (
      event: OrchestrationV2DomainEvent,
      keepStoredContextUsage = false,
    ) =>
      (event.type === "provider-thread.updated" &&
        (keepStoredContextUsage || event.runId != null)) ||
      (event.type === "runtime-request.updated" &&
        event.payload.kind === "user_input" &&
        event.payload.answers === undefined) ||
      (event.type === "turn-item.updated" &&
        event.payload.type === "user_input_request" &&
        event.payload.questionAnswer === undefined);

    // One batch for a whole write: per event its position, insert and projections, so that each
    // projection's `last_insert_rowid()` is its own event, then the high-water mark and the outbox.
    // Undefined when a statement depends on a row that has to be read first; those events are
    // normalized, appended and projected step by step in a transaction.
    const prepareWrite = Effect.fnUntraced(function* (input: {
      readonly commandId?: CommandId;
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
      readonly moveTurnItemToEnd?: OrchestrationV2TurnItem["id"];
      readonly keepStoredContextUsage?: boolean;
      /** The events already went through normalizeEvents. */
      readonly normalized?: boolean;
    }) {
      const { events, normalized = false } = input;
      if (!projectionStore.prepareProgress) return undefined;
      if (
        events.length === 0 ||
        events.some(
          (event) =>
            ProjectionStore.projectionReadsStoredRow(event) ||
            (!normalized && normalizationReadsStoredRow(event, input.keepStoredContextUsage)),
        )
      ) {
        return undefined;
      }
      const runOrdinals = runOrdinalsIn(events);
      const positions: Array<ReturnType<typeof TurnItemPositionStore.preparePosition> | undefined> =
        [];
      for (const event of events) {
        if (normalized || event.type !== "turn-item.updated") {
          positions.push(undefined);
          continue;
        }
        const position = TurnItemPositionStore.positionInput(
          event.payload,
          event.payload.runId === null ? undefined : runOrdinals.get(event.payload.runId),
          event.payload.id === input.moveTurnItemToEnd,
        );
        // The newest run is the one before this write, but its projection would land first.
        if (runOrdinals.size > 0 && position.placement === "newest_run") return undefined;
        positions.push(TurnItemPositionStore.preparePosition(sql, position));
      }
      const prepared = yield* eventStore.prepareAppend({
        ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
        events,
        ordinals: positions.map((position) => position?.ordinal),
      });
      if (prepared === undefined) return undefined;
      const statements: Array<Statement.Statement<unknown>> = [
        DeletionWriterFence.reservationGuard(sql),
      ];
      if (input.commandId !== undefined) {
        const id = input.commandId;
        statements.push(sql`SELECT json('reserved command ' || ${id}) WHERE
          EXISTS (SELECT 1 FROM jones_legacy_bootstrap_commands WHERE command_id = ${id})
          OR EXISTS (SELECT 1 FROM jones_imported_history_choices WHERE command_id = ${id})
          OR EXISTS (SELECT 1 FROM jones_runtime_stop_intents WHERE command_id = ${id})`);
      }
      for (const event of events) {
        if (event.type === "provider-thread.updated")
          statements.push(sql`SELECT json('retained identity ' || provider_thread_id)
            FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ${event.payload.id}
            AND json_extract(payload_json,'$.runtimeIdentity') IS NOT NULL`);
        if (event.type === "run.created")
          statements.push(sql`SELECT json('bound checkout ' || thread_id)
            FROM orchestration_v2_projection_threads WHERE thread_id = ${event.threadId}
            AND json_extract(payload_json,'$.worktreePath') IS NOT NULL`);
      }
      const insertIndexes: Array<number> = [];
      for (const [i, insert] of prepared.inserts.entries()) {
        const position = positions[i];
        const projections = yield* projectionStore.prepareProgress(
          events[i]!,
          insert.payloadJson,
          position?.ordinal,
        );
        statements.push(...(position?.writes ?? []));
        insertIndexes.push(statements.length);
        statements.push(insert.statement, ...projections);
      }
      const providerBatch = yield* ProjectionStore.ProviderBatchProjectionState;
      if (providerBatch === undefined) statements.push(yield* ProjectionStore.finishProgress(sql));
      statements.push(...(yield* effectOutbox.prepareEnqueue(input.effects ?? [])));
      return {
        statements,
        stored: (results: ReadonlyArray<ReadonlyArray<unknown>>) => {
          const stored = prepared.stored(insertIndexes.map((index) => results[index]!));
          if (providerBatch !== undefined) {
            providerBatch.projectedSequence = stored.at(-1)!.sequence;
          }
          return stored;
        },
      };
    });

    // The enclosing write or commit span already traces this per-event projection merge.
    const updateDelegatedCompletionOnly = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      includesRun: (runId: RunId) => boolean,
    ) {
      return yield* Effect.forEach(events, (event) =>
        Effect.gen(function* () {
          if (event.type !== "run.updated" || !includesRun(event.payload.id)) return event;
          const { runs } = yield* projectionStore.getThreadRecords(event.threadId, ["runs"], {
            runIds: [event.payload.id],
          });
          const current = runs[0];
          return current === undefined
            ? event
            : {
                ...event,
                payload: { ...current, delegatedCompletion: event.payload.delegatedCompletion },
              };
        }),
      );
    });

    // Jones: write options the progress path honours. Any other guard, hold or
    // runtime-identity check needs the guarded transaction below.
    const progressWriteOptions = new Set([
      "events",
      "effects",
      "decoded",
      "skipUnchangedProviderNodes",
      "moveTurnItemToEnd",
      "keepStoredContextUsage",
    ]);
    let deletionReservationSeen = false;
    const isProgressWrite = (input: object) =>
      Object.entries(input).every(
        ([key, value]) => value === undefined || value === false || progressWriteOptions.has(key),
      );

    interface ProgressWrite {
      readonly event: OrchestrationV2DomainEvent;
      readonly prefix: ReadonlyArray<Statement.Statement<unknown>>;
      readonly insert: Statement.Statement<{
        readonly sequence: number;
        readonly ordinal?: number;
      }>;
      readonly projections: ReadonlyArray<Statement.Statement<unknown>>;
      readonly payloadLength: number;
    }
    type ProgressResult = OrchestrationV2StoredEvent | undefined | SqlError.SqlError;
    interface ProgressGroup {
      readonly writes: ProgressWrite[];
      length: number;
      readonly done: Deferred.Deferred<ReadonlyArray<ProgressResult>, SqlError.SqlError>;
    }
    let waiting: ProgressGroup | undefined;
    const commitProgress = (group: ProgressGroup) =>
      publishInOrder(
        (takeLane) =>
          // Jones: progress is prepared outside a transaction, so the deletion fence
          // runs in each batch. Check table presence on the writer before reserving
          // the atomic batch so saturated readers cannot stall progress commits.
          Effect.flatMap(tables("jones_deletion_worktree_admissions"), (fenced) =>
            NodeSqliteClient.withAtomicBatches(sql, (batch) =>
              Effect.gen(function* () {
                if (waiting === group) waiting = undefined;
                const highWater = yield* ProjectionStore.finishProgress(sql);
                const execute = (writes: ProgressWrite[]) => {
                  const statements: Statement.Statement<unknown>[] = fenced
                    ? [DeletionWriterFence.reservationGuard(sql)]
                    : [];
                  const rows: number[] = [];
                  for (const write of writes) {
                    statements.push(...write.prefix);
                    rows.push(statements.length);
                    statements.push(write.insert);
                    statements.push(...write.projections);
                  }
                  statements.push(highWater);
                  return batch(statements).pipe(
                    Effect.map((results) =>
                      writes.map(({ event }, i) => {
                        const row = results[rows[i]!]![0] as
                          | { sequence: number; ordinal?: number }
                          | undefined;
                        if (!row) return undefined;
                        const normalized =
                          event.type === "turn-item.updated" && row.ordinal !== undefined
                            ? { ...event, payload: { ...event.payload, ordinal: row.ordinal } }
                            : event;
                        return { sequence: row.sequence, commandId: null, event: normalized };
                      }),
                    ),
                  );
                };
                yield* takeLane;
                // Only a definite constraint rollback is safe to retry. Keep the writer
                // until every member settles so a newer snapshot cannot overtake it.
                return yield* execute(group.writes).pipe(
                  Effect.catchIf(
                    (error) =>
                      group.writes.length > 1 &&
                      (error.reason._tag === "UniqueViolation" ||
                        error.reason._tag === "ConstraintError"),
                    () =>
                      Effect.forEach(group.writes, (write) =>
                        execute([write]).pipe(
                          Effect.match({
                            onFailure: (error) => error,
                            onSuccess: (events) => events[0],
                          }),
                        ),
                      ),
                  ),
                );
              }),
            ),
          ),
        (events: ReadonlyArray<ProgressResult>) => {
          const committed = events.filter((event) => event !== undefined && "sequence" in event);
          return committed.length > 0 ? publishStoredEvents(committed, []) : Effect.void;
        },
      );

    // Only join writes already waiting for SQLite. A large group wakes every
    // producer in the same event loop turn, delaying interactive commands.
    const writeProgress = Effect.fnUntraced(function* (write: ProgressWrite) {
      let group = waiting;
      if (!group || group.writes.length >= 16 || group.length + write.payloadLength > 256 * 1024) {
        group = { writes: [], length: 0, done: Deferred.makeUnsafe() };
        waiting = group;
      }
      const index = group.writes.push(write) - 1;
      group.length += write.payloadLength;
      if (index === 0) {
        const exit = yield* Effect.exit(commitProgress(group));
        if (waiting === group) waiting = undefined;
        Deferred.doneUnsafe(group.done, exit);
      }
      const result = (yield* Deferred.await(group.done))[index];
      if (SqlError.isSqlError(result)) return yield* result;
      return result === undefined ? [] : [result];
    }, Effect.uninterruptible);

    const writeEffect = Effect.fn("orchestrationV2.EventSink.write")(function* (
      input: Parameters<EventSinkV2Shape["writeWithEffects"]>[0] &
        Pick<
          Parameters<EventSinkV2Shape["write"]>[0],
          "moveTurnItemToEnd" | "decoded" | "replaceProviderSessionSequences" | "skipUnchangedNode"
        >,
    ) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.thread_id": input.events[0]?.threadId ?? null,
      });

      for (const event of input.events) {
        if (event.type === "provider-session.attached")
          yield* revalidateRuntimeUseAttachmentBeforePublication(
            event.threadId,
            event.payload.id,
          ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      }

      const recordStartCheckout =
        input.queuePromotion !== undefined && Option.isSome(preparedCheckout)
          ? yield* preparedCheckout.value.captureStart({
              ...input.queuePromotion,
              commandType: "queue.start",
              events: input.events,
              effects: input.effects,
            })
          : undefined;
      const batch = yield* CurrentProviderBatch;
      if (batch !== undefined) batch.eventCount += input.events.length;
      const event = input.events[0];
      const prepareInsert = eventStore.prepareProgressInsert;
      const prepareProjection = projectionStore.prepareProgress;
      if (
        batch === undefined &&
        event !== undefined &&
        input.events.length === 1 &&
        input.effects.length === 0 &&
        isProgressWrite(input) &&
        prepareInsert &&
        prepareProjection &&
        Option.isNone(yield* Effect.serviceOption(sql.transactionService))
      ) {
        const position =
          event.type === "turn-item.updated" &&
          (event.payload.type === "dynamic_tool" || event.payload.type === "command_execution") &&
          input.moveTurnItemToEnd === undefined
            ? TurnItemPositionStore.preparePosition(sql, {
                threadId: event.payload.threadId,
                turnItemId: event.payload.id,
                runId: event.payload.runId,
                keepExisting: event.payload.status === "pending",
              })
            : undefined;
        // A complete snapshot has no dependent reads, answer merge or outbox work.
        // Jones: token usage arms start refusals and result wakes, and a delegated
        // completion message is admitted against start-refusal holds, so both stay guarded.
        if (
          position ||
          event.type === "node.updated" ||
          (event.type === "message.updated" && event.payload.delegatedCompletion === undefined) ||
          event.type === "plan.updated"
        ) {
          // Jones: the deletion fence runs in the commit batch. An open reservation
          // sends the write down the guarded path, which decides whether it applies.
          // Until a batch meets one, preparation stays free of reads, as upstream's is.
          // Check on the writer so saturated readers cannot stall progress commits.
          const openReservation = deletionWriterFence
            .hasOpenReservation()
            .pipe(Effect.tap((open) => Effect.sync(() => (deletionReservationSeen = open))));
          const progress = Effect.gen(function* () {
            if (deletionReservationSeen && (yield* openReservation)) return undefined;
            const insert = yield* prepareInsert(
              event,
              position?.ordinal,
              input.skipUnchangedProviderNodes === true || input.skipUnchangedNode === true,
              input.decoded,
            );
            const projections = yield* prepareProjection(
              event,
              insert.payloadJson,
              position?.ordinal,
            );
            return yield* coordinator.barrier(
              writeProgress({
                event,
                prefix: position?.writes ?? [],
                insert: insert.statement,
                payloadLength: insert.payloadJson.length,
                projections,
              }),
              [event.threadId],
            );
          }).pipe(
            Effect.catchIf(SqlError.isSqlError, (error) =>
              openReservation.pipe(
                Effect.flatMap((open) => (open ? Effect.undefined : Effect.fail(error))),
              ),
            ),
          );
          const written = yield* progress;
          if (written !== undefined) return written;
        }
      }
      if (
        batch === undefined &&
        isProgressWrite(input) &&
        (input.events.length > 1 || input.effects.length > 0) &&
        canPrepare(input) &&
        input.onlyIf === undefined &&
        input.unlessNativeThreadOwned === undefined &&
        input.replaceProviderSessionSequences === undefined &&
        input.updateDelegatedCompletionOnly !== true &&
        input.guardPendingRequestCancellations !== true &&
        input.skipUnchangedNode !== true &&
        Option.isNone(yield* Effect.serviceOption(sql.transactionService))
      ) {
        const outcomes = yield* prepareKnownOutcomes(input.events);
        const prepared = outcomes && (yield* prepareWrite(input));
        if (prepared !== undefined) {
          const written = yield* coordinator
            .barrier(
              commitAtomicAndPublish(
                (batch) => batch(prepared.statements).pipe(Effect.map(prepared.stored)),
                (stored) => publishWrite(input.effects, stored, outcomes!),
              ),
              projectedThreadIds(input.events),
            )
            .pipe(Effect.catchIf(needsGuardedWrite, () => Effect.undefined));
          if (written !== undefined) return written;
        }
      }
      const { committed } = yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
          if (
            input.startRefusalHold !== undefined &&
            (Option.isNone(startRefusals) ||
              !(yield* startRefusals.value.validateReservation(input.startRefusalHold)))
          )
            return { accepted: false, committed: [], outcomes: [] };
          if (input.queuePromotion !== undefined) {
            const { commandId, threadId, runId } = input.queuePromotion;
            const current = yield* projectionStore.getRun(threadId, runId);
            if (
              current?.status !== "queued" ||
              current.queueHeld === true ||
              Option.isSome(yield* commandReceipts.getByCommandId(commandId))
            )
              return yield* new EventSinkWriteError({
                commandId,
                eventCount: input.events.length,
                cause: "The queue promotion no longer owns the queued run.",
                queueAdvanceDeferred: true,
              });
          }
          if (input.queueAdvanceRevalidate !== undefined) yield* input.queueAdvanceRevalidate;
          if (
            input.wakeDeliveryStillCurrent !== undefined &&
            !(yield* input.wakeDeliveryStillCurrent)
          )
            return { accepted: false, committed: [], outcomes: [] };
          if (input.onlyIf !== undefined && !(yield* input.onlyIf)) {
            return { accepted: false, committed: [], outcomes: [] };
          }
          // Check ownership in the same transaction that claims the native session.
          const imported = input.unlessNativeThreadOwned;
          if (imported?.nativeThreadRef != null) {
            const owners = yield* sql`
              SELECT 1
              FROM orchestration_v2_projection_provider_threads
              WHERE driver = ${imported.driver}
                AND provider_instance_id = ${imported.providerInstanceId}
                AND thread_id IS NOT ${imported.appThreadId}
                AND (
                  CASE
                    WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
                  END
                ) = ${imported.nativeThreadRef.nativeId}
              LIMIT 1
            `;
            if (owners.length > 0) return { accepted: false, committed: [], outcomes: [] };
          }
          // Checkpoint capture can finish after a cohort writer reads its parent run.
          // Merge in this transaction so the event log and projection keep that completion.
          const events = input.updateDelegatedCompletionOnly
            ? yield* updateDelegatedCompletionOnly(input.events, () => true)
            : input.events;
          const identityEvents = yield* guardRuntimeIdentity({ ...input, events });
          if (identityEvents === null) return { accepted: false, committed: [], outcomes: [] };
          const pendingRequests =
            input.guardPendingRequestCancellations === true
              ? yield* guardRequestCancellations(identityEvents)
              : identityEvents;
          const normalized = yield* normalizeEvents(
            input.releasedRequestSession === undefined
              ? pendingRequests
              : yield* guardReleasedRequests(pendingRequests, input.releasedRequestSession),
            input.moveTurnItemToEnd,
            input.keepStoredContextUsage,
          );
          const committed = yield* eventStore
            .append({
              ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
              events:
                input.skipUnchangedProviderNodes === true || input.skipUnchangedNode === true
                  ? yield* filterUnchangedProviderNodes(normalized)
                  : normalized,
            })
            .pipe(Effect.map((stored) => stored.filter(isPublicStoredOrchestrationEvent)));
          if (committed.length > 0 && input.replaceProviderSessionSequences?.length) {
            const minSeq = Math.min(...committed.map((stored) => stored.sequence));
            const threads = [...new Set(committed.map((stored) => stored.event.threadId))];
            yield* sql`
              DELETE FROM orchestration_events
              WHERE sequence IN ${sql.in(input.replaceProviderSessionSequences)}
                AND sequence < ${minSeq}
                AND aggregate_kind = 'thread'
                AND stream_id IN ${sql.in(threads)}
                AND event_type = 'provider-session.updated'
            `;
          }
          const outcomes = yield* applyStoredEvents(committed, { queueHold: input.queueHold });
          if (input.runtimeEvidence !== undefined)
            yield* taskStops.recordClosedShellRoster(
              input.backgroundShellRosterClosedFor,
              committed,
              input.runtimeEvidence,
            );
          if (input.startRefusalHold !== undefined && Option.isSome(startRefusals))
            yield* startRefusals.value.reserve(input.startRefusalHold, committed.at(-1)!.sequence);
          yield* enqueueEffects(
            input.effects,
            committed.map((stored) => stored.event),
          );
          if (Option.isSome(checkoutIntent))
            yield* CheckoutCommit.withDerived(
              sql,
              { storedEvents: committed, effects: input.effects },
              checkoutIntent.value.linkEffects({ storedEvents: committed, effects: input.effects }),
            );
          if (input.queuePromotion !== undefined) {
            const { commandId, threadId, runId } = input.queuePromotion;
            const last = committed.at(-1);
            if (
              last === undefined ||
              last.commandId !== commandId ||
              last.event.type !== "run.updated" ||
              last.event.threadId !== threadId ||
              last.event.payload.id !== runId ||
              last.event.payload.status !== "starting" ||
              !input.effects.some(
                (effect) =>
                  effect.commandId === commandId &&
                  effect.threadId === threadId &&
                  effect.request.type === "provider-turn.start" &&
                  effect.request.runId === runId,
              )
            )
              return yield* new EventSinkWriteError({
                commandId,
                eventCount: input.events.length,
                cause: "The queue promotion did not record its exact start.",
              });
            const receipt = {
              commandId,
              threadId,
              commandType: "queue.start",
              acceptedAt: last.event.occurredAt,
              resultSequence: last.sequence,
              status: "accepted" as const,
              error: null,
            };
            yield* commandReceipts.upsert(receipt);
            if (recordStartCheckout !== undefined)
              yield* recordStartCheckout({ receipt, storedEvents: committed });
          }
          return { accepted: true, committed, outcomes };
        }).pipe(Effect.withTracerEnabled(false)),
        ({ accepted, committed, outcomes }) =>
          Effect.gen(function* () {
            if (!accepted) return;
            historicalTerminals.rememberCommitted(input.effects, committed);
            if (input.effects.length > 0) {
              yield* effectOutbox.notifyAvailable(
                EffectOutbox.lanesForEffects(input.effects),
                input.effects.length,
              );
            }
            yield* publishStoredEvents(committed, outcomes);
          }),
      );
      return committed;
    });

    const cancelUnsettledEffects = (threadId: ThreadId, cancellation?: EffectCancellation) =>
      cancellation === undefined
        ? Effect.succeed([])
        : effectOutbox.cancelUnsettled({ threadId, ...cancellation });

    const writeIfRunCurrentEffect = Effect.fn("orchestrationV2.EventSink.writeIfRunCurrent")(
      function* (input: Parameters<EventSinkV2Shape["writeIfRunCurrent"]>[0]) {
        yield* Effect.annotateCurrentSpan({
          "orchestration_v2.command_id": input.commandId ?? null,
          "orchestration_v2.event_count": input.events.length,
          "orchestration_v2.run_id": input.runId,
          "orchestration_v2.thread_id": input.threadId,
        });

        const write = commitThenPublish(
          [input.threadId, ...projectedThreadIds(input.events)],
          Effect.gen(function* () {
            const runQuery = sql<{
              readonly status: string;
              readonly active_attempt_id: string | null;
              readonly provider_thread_id: string | null;
            }>`
              SELECT
                status,
                provider_thread_id,
                json_extract(payload_json, '$.activeAttemptId') AS active_attempt_id
              FROM orchestration_v2_projection_runs
              WHERE run_id = ${input.runId}
                AND thread_id = ${input.threadId}
              LIMIT 1
            `;
            const guardQueries: Array<Statement.Statement<unknown>> = [runQuery];
            let interruptIdx = -1;
            if (input.unlessInterruptRequested !== undefined) {
              const { requestId, resultId } = input.unlessInterruptRequested;
              interruptIdx = guardQueries.length;
              guardQueries.push(sql<{ readonly pending: number }>`
                SELECT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${input.threadId} AND turn_item_id = ${requestId}
                ) AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${input.threadId} AND turn_item_id = ${resultId}
                ) AS pending
              `);
            }
            let turnsIdx = -1;
            if (input.whileProviderTurnsStopped !== undefined) {
              turnsIdx = guardQueries.length;
              guardQueries.push(sql`
                SELECT 1
                FROM orchestration_v2_projection_provider_turns
                WHERE provider_turn_id IN ${sql.in(input.whileProviderTurnsStopped)}
                  AND status NOT IN ('cancelled', 'interrupted')
                LIMIT 1
              `);
            }
            const guardResults =
              guardQueries.length === 1 ? [yield* runQuery] : yield* sql.batch(guardQueries);
            const current = (
              guardResults[0] as ReadonlyArray<{
                readonly provider_thread_id: string | null;
                readonly status: string;
                readonly active_attempt_id: string | null;
              }>
            )[0];
            if (
              current === undefined ||
              current.status !== input.expectedStatus ||
              current.active_attempt_id !== input.activeAttemptId ||
              (input.expectedProviderThreadId !== undefined &&
                current.provider_thread_id !== input.expectedProviderThreadId)
            ) {
              return {
                committed: false as const,
                storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
              };
            }
            if (
              input.deferRecoveryFailureForAncestorStop === true &&
              !(yield* maySettleRecoveryStartFailure(sql, input.threadId, input.runId, {
                activeClaimOnly: true,
              }))
            ) {
              return yield* new EventSinkWriteError({
                eventCount: input.events.length,
                cause: "Recovered start settlement is waiting for an accepted Stop.",
              });
            }
            if (interruptIdx !== -1) {
              const pending = guardResults[interruptIdx] as ReadonlyArray<{
                readonly pending: number;
              }>;
              if (pending[0]?.pending === 1) {
                return {
                  committed: false as const,
                  storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                };
              }
            }
            if (turnsIdx !== -1 && input.whileProviderTurnsStopped !== undefined) {
              const reported = guardResults[turnsIdx] as ReadonlyArray<unknown>;
              const reports =
                reported.length > 0
                  ? []
                  : coordinator.pendingTurnReports(input.whileProviderTurnsStopped);
              if (reported.length > 0 || reports.length > 0) {
                return {
                  committed: false as const,
                  storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                  reports,
                };
              }
            }

            const guardedEvents = yield* guardRuntimeIdentity(input);
            // Jones hook: a recreated checkout binds only against the current projection, in this transaction.
            const identityEvents =
              input.checkoutRecreation === undefined || guardedEvents === null
                ? guardedEvents
                : bindRecreatedCheckout(
                    yield* projectionStore.getThread(input.threadId),
                    input.checkoutRecreation,
                    guardedEvents,
                  );
            if (identityEvents === null)
              return {
                committed: false as const,
                storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
              };
            const requested =
              input.keepEndedProviderTurns === true
                ? yield* Effect.filter(identityEvents, (event) =>
                    event.type === "provider-turn.updated"
                      ? Effect.map(isStoredProviderTurnEnded(event.payload.id), (ended) => !ended)
                      : Effect.succeed(true),
                  )
                : identityEvents;
            const events =
              input.expectedStatus === "starting"
                ? yield* Effect.forEach(requested, (event) =>
                    keepStoredBackgroundTasks(event, input.loadedFromBackgroundTasks),
                  )
                : requested;
            const normalized = yield* normalizeEvents(
              input.guardPendingRequestCancellations === true
                ? yield* guardRequestCancellations(events)
                : events,
              undefined,
              input.keepStoredContextUsage,
            );
            const storedEvents = yield* eventStore
              .append({
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                events:
                  input.skipUnchangedProviderNodes === true
                    ? yield* filterUnchangedProviderNodes(normalized)
                    : normalized,
              })
              .pipe(Effect.map((stored) => stored.filter(isPublicStoredOrchestrationEvent)));
            const outcomes = yield* applyStoredEvents(storedEvents, { queueHold: input.queueHold });
            if (
              input.refusedBeforePrompt &&
              storedEvents.some(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.id === input.runId &&
                  event.payload.activeAttemptId === input.activeAttemptId &&
                  event.payload.status === "failed",
              )
            )
              yield* refusedStarts.record(input.threadId, input.runId, input.activeAttemptId);
            if (input.unofferedClaudeTurnId !== undefined)
              yield* taskStops.recordUnoffered(
                input.threadId,
                input.runId,
                input.activeAttemptId,
                input.unofferedClaudeTurnId,
              );
            if (input.backgroundShellRosterClosedFor === input.activeAttemptId)
              yield* taskStops.recordClosedShellRoster(
                input.backgroundShellRosterClosedFor,
                storedEvents,
              );
            if (
              input.startRefusalReason !== undefined &&
              input.expectedStatus === "starting" &&
              Option.isSome(startRefusals)
            )
              yield* startRefusals.value.certify(
                { threadId: input.threadId, runId: input.runId, attemptId: input.activeAttemptId },
                input.startRefusalReason,
                storedEvents,
                { certified: dependencies.wakes.certified },
              );
            const cancelledEffectIds = yield* cancelUnsettledEffects(
              input.threadId,
              input.cancelUnsettledEffects,
            );
            const effects = input.effects ?? [];
            yield* enqueueEffects(
              effects,
              storedEvents.map((stored) => stored.event),
            );
            if (Option.isSome(checkoutIntent))
              yield* CheckoutCommit.withDerived(
                sql,
                { storedEvents, effects },
                checkoutIntent.value.linkEffects({ storedEvents, effects }),
              );
            yield* claudeStarts.stage(storedEvents, cancelledEffectIds);
            return { committed: true as const, storedEvents, outcomes, cancelledEffectIds };
          }),
          (result) =>
            Effect.gen(function* () {
              if (!result.committed) return;
              historicalTerminals.rememberCommitted(input.effects ?? [], result.storedEvents);
              if (result.cancelledEffectIds.length > 0) {
                yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
              }
              if (input.effects !== undefined && input.effects.length > 0) {
                yield* effectOutbox.notifyAvailable(
                  EffectOutbox.lanesForEffects(input.effects),
                  input.effects.length,
                );
              }
              yield* publishStoredEvents(result.storedEvents, result.outcomes);
            }),
        );
        // A completion needs this same writer. Outside the transaction wait for just one
        // report, since a second subscriber may still be processing a copy of the same event.
        let result = yield* write;
        while (result.reports?.length) {
          yield* Effect.raceAll(result.reports);
          result = yield* write;
        }
        return result;
      },
    );

    // The enclosing write span already traces this ownership check.
    const rosterBeforeNewerTurn = Effect.fnUntraced(function* (
      input: Parameters<EventSinkV2Shape["writeIfProviderThreadOwner"]>[0],
    ): Effect.fn.Return<ReadonlyArray<OrchestrationV2DomainEvent>, unknown> {
      const waiting = yield* sql`
        SELECT 1
        FROM orchestration_v2_projection_provider_threads p
        JOIN orchestration_v2_projection_runs r
          ON r.thread_id = p.thread_id
         AND r.ordinal = p.last_run_ordinal
        WHERE p.provider_thread_id = ${input.providerThreadId}
          AND p.last_run_ordinal > ${input.expectedLastRunOrdinal}
          AND NOT EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_provider_turns t
            WHERE t.run_attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
          )
        LIMIT 1
      `;
      if (waiting.length === 0) return [];
      const stored = yield* readStoredProviderThread(input.providerThreadId);
      if (stored === undefined) return [];
      return input.events.flatMap((event) =>
        event.type === "provider-thread.updated" && event.payload.id === stored.id
          ? [
              {
                ...event,
                payload: {
                  ...stored,
                  pendingBackgroundTasks: event.payload.pendingBackgroundTasks,
                  updatedAt: event.payload.updatedAt,
                },
              },
            ]
          : [],
      );
    });

    const writeIfProviderThreadOwnerEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfProviderThreadOwner",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfProviderThreadOwner"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.provider_thread_id": input.providerThreadId,
        "orchestration_v2.run_id": input.runId,
        "orchestration_v2.active_attempt_id": input.activeAttemptId,
        "orchestration_v2.expected_last_run_ordinal": input.expectedLastRunOrdinal,
      });

      return yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
          const rows = yield* sql<{
            readonly active_attempt_id: string | null;
            readonly last_run_ordinal: number | null;
          }>`
            SELECT
              json_extract(r.payload_json, '$.activeAttemptId') AS active_attempt_id,
              p.last_run_ordinal
            FROM orchestration_v2_projection_provider_threads p
            JOIN orchestration_v2_projection_runs r
              ON r.run_id = ${input.runId}
             AND r.thread_id = p.thread_id
            WHERE p.provider_thread_id = ${input.providerThreadId}
            LIMIT 1
          `;
          const current = rows[0];
          const owned =
            current !== undefined && current.active_attempt_id === input.activeAttemptId;
          const events = !owned
            ? []
            : current.last_run_ordinal === input.expectedLastRunOrdinal
              ? input.events
              : yield* rosterBeforeNewerTurn(input);
          if (events.length === 0) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const identityEvents = yield* guardRuntimeIdentity({ ...input, events });
          if (identityEvents === null)
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          const normalized = yield* normalizeEvents(
            input.guardPendingRequestCancellations === true
              ? yield* guardRequestCancellations(identityEvents)
              : identityEvents,
          );
          const storedEvents = yield* eventStore
            .append({
              ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
              events:
                input.skipUnchangedProviderNodes === true || input.skipUnchangedNode === true
                  ? yield* filterUnchangedProviderNodes(normalized)
                  : normalized,
            })
            .pipe(Effect.map((stored) => stored.filter(isPublicStoredOrchestrationEvent)));
          const outcomes = yield* applyStoredEvents(storedEvents);
          if (input.backgroundShellRosterClosedFor === input.activeAttemptId)
            yield* taskStops.recordClosedShellRoster(
              input.backgroundShellRosterClosedFor,
              storedEvents,
            );
          return { committed: true as const, storedEvents, outcomes };
        }),
        (result) =>
          result.committed
            ? publishStoredEvents(result.storedEvents, result.outcomes)
            : Effect.void,
      );
    });

    // Appends the events only if the stored payload still matches, in one transaction.
    const writeIfStoredPayloadMatches = <E>(
      readStoredPayload: Effect.Effect<ReadonlyArray<{ readonly payload_json: string }>, E>,
      expectedJson: string,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      matchesWithDefaults?: (stored: string, expected: string) => boolean,
    ) =>
      commitThenPublish(
        projectedThreadIds(events),
        Effect.gen(function* () {
          const rows = yield* readStoredPayload;
          const stored = rows[0]?.payload_json;
          if (
            stored === undefined ||
            (stored !== expectedJson && !matchesWithDefaults?.(stored, expectedJson))
          ) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const normalized = yield* normalizeEvents(events);
          const storedEvents = yield* eventStore
            .append({ events: normalized })
            .pipe(Effect.map((stored) => stored.filter(isPublicStoredOrchestrationEvent)));
          const outcomes = yield* applyStoredEvents(storedEvents);
          return { committed: true as const, storedEvents, outcomes };
        }),
        (result) =>
          result.committed
            ? publishStoredEvents(result.storedEvents, result.outcomes)
            : Effect.void,
      );

    const writeIfProviderThreadUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfProviderThreadUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfProviderThreadUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.provider_thread_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeProviderThreadPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
        matchesProviderThreadWithDefaults,
      );
    });

    const writeIfTurnItemUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfTurnItemUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfTurnItemUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.turn_item_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeTurnItemPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    const writeIfSubagentUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfSubagentUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfSubagentUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.subagent_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeSubagentPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_subagents
          WHERE subagent_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    // Matches the whole message: another constraint, or a trigger's error, is a failed command.
    const isCommandIdTaken = ({ reason }: SqlError.SqlError) =>
      (reason.cause as { readonly message?: unknown } | undefined)?.message ===
      "UNIQUE constraint failed: orchestration_command_receipts.command_id";

    const existingCommandResult =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (commandId: CommandId) {
        const existing = yield* commandReceipts.getByCommandId(commandId);
        if (Option.isNone(existing)) {
          const projectExisting = yield* commandReceipts.getProjectByCommandId(commandId);
          if (Option.isSome(projectExisting)) {
            return yield* Effect.fail(
              `Command ${commandId} was already used by a project command.` as const,
            );
          }
          return yield* Effect.die(
            new Error(`Command receipt ${commandId} disappeared during its transaction.`),
          );
        }
        const storedEvents = yield* eventStore.readByCommandId({ commandId }).pipe(
          Stream.filter(isPublicStoredOrchestrationEvent),
          Stream.runCollect,
          Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
        );
        return { receipt: existing.value, storedEvents };
      });

    const commitCommandEffect = Effect.fn("orchestrationV2.EventSink.commitCommand")(function* (
      input: Parameters<EventSinkV2Shape["commitCommand"]>[0],
    ) {
      if (
        (input.commandType === "legacy-bootstrap.guard-rejection-delete" ||
          input.commandType === "legacy-bootstrap.failure-delete") &&
        input.legacyBootstrap?.mutation.kind !== "delete"
      )
        return yield* new LegacyStorageError({ reason: "private_delete_owner_required" });
      const ordinaryCommand = input.ordinaryCheckoutCommand ?? input.importedHistory?.command;
      if (
        input.importedHistory !== undefined &&
        input.ordinaryCheckoutCommand !== undefined &&
        (yield* decodedCommand(input.ordinaryCheckoutCommand)).digest !==
          (yield* decodedCommand(input.importedHistory.command)).digest
      )
        return yield* new CheckoutError({ reason: "identity" });
      if (
        input.ordinaryCheckout !== undefined &&
        (Option.isNone(checkoutIntent) ||
          ordinaryCommand === undefined ||
          input.nativeCreation !== undefined)
      )
        return yield* new CheckoutError({ reason: "unavailable" });
      let ordinary: CheckoutIntent.PreparedIntent | undefined;
      if (Option.isSome(checkoutIntent) && input.nativeCreation === undefined) {
        if (ordinaryCommand === undefined)
          return yield* new CheckoutError({ reason: "unavailable" });
        if (
          ordinaryCommand.commandId !== input.commandId ||
          ordinaryCommand.type !== input.commandType
        )
          return yield* new CheckoutError({ reason: "identity" });
        yield* checkoutIntent.value.replay(ordinaryCommand, input.threadId);
        const existing = yield* commandReceipts.getByCommandId(input.commandId);
        if (Option.isNone(existing)) {
          const batch = yield* CurrentProviderBatch;
          const transaction = yield* Effect.serviceOption(sql.transactionService);
          const preprepared = input.ordinaryCheckout?.prepared;
          // A batch can consume same-fiber, already captured SQL-only evidence.
          // Shared acceptance must instead own a fresh outer local transaction.
          if (
            (Option.isSome(transaction) || batch !== undefined) &&
            (batch === undefined ||
              preprepared === undefined ||
              input.ordinaryCheckout?.localAcceptance !== undefined)
          )
            return yield* new CheckoutError({ reason: "unavailable" });
          const plan: CheckoutIntent.IntentPlan = {
            command: ordinaryCommand,
            threadId: input.threadId,
            events: input.events,
            effects: input.effects,
            ...(input.ordinaryCheckout?.preparation === undefined
              ? {}
              : { preparation: input.ordinaryCheckout.preparation }),
            ...(input.ordinaryCheckout?.localAcceptance === undefined
              ? {}
              : { localAcceptance: input.ordinaryCheckout.localAcceptance }),
          };
          ordinary = preprepared ?? (yield* checkoutIntent.value.prepare(plan));
          yield* CheckoutCommit.validatePlan(ordinary, plan);
        }
      }

      // Observe filesystem identity before the writer. Record it only with the
      // accepted command and its original start effect.
      const recordPreparedCheckout = Option.isSome(preparedCheckout)
        ? yield* preparedCheckout.value.captureStart(input)
        : undefined;
      if (
        input.commandType === "thread.turn.start" &&
        Object.keys(input).every((key) =>
          ["commandId", "threadId", "commandType", "acceptedAt", "events", "effects"].includes(key),
        ) &&
        !isQuestionAnswerCommandId(input.commandId) &&
        !input.commandId.startsWith("mcp-launch:v1:") &&
        canPrepare(input) &&
        (yield* CurrentProviderBatch) === undefined &&
        Option.isNone(yield* Effect.serviceOption(sql.transactionService))
      ) {
        const outcomes = yield* prepareKnownOutcomes(input.events);
        const prepared =
          outcomes &&
          (yield* prepareWrite({
            commandId: input.commandId,
            events: input.events,
            effects: input.effects,
          }));
        if (prepared !== undefined) {
          const reserved: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          };
          const { reserve, settle } = yield* commandReceipts.prepareCommit(reserved);
          const storedEvents = yield* coordinator.barrier(
            commitAtomicAndPublish(
              (batch) =>
                batch([reserve, ...prepared.statements, settle]).pipe(
                  Effect.map((results) => prepared.stored(results.slice(1))),
                  Effect.catchIf(
                    (error) => isCommandIdTaken(error) || needsGuardedWrite(error),
                    () => Effect.undefined,
                  ),
                ),
              (stored) =>
                stored === undefined ? Effect.void : publishWrite(input.effects, stored, outcomes!),
            ),
            [input.threadId, ...projectedThreadIds(input.events)],
            "command",
          );
          if (storedEvents !== undefined) {
            return {
              receipt: { ...reserved, resultSequence: storedEvents.at(-1)!.sequence },
              storedEvents,
              committed: true,
              cancelledEffectCount: 0,
            };
          }
          // A reserved ID or an existing receipt requires full Jones replay validation.
        }
      }
      const result = yield* commitThenPublish(
        [input.threadId, ...projectedThreadIds(input.events)],
        Effect.gen(function* () {
          const legacy = input.legacyBootstrap;
          const privateDelete = legacy?.mutation.kind === "delete";
          if (
            privateDelete &&
            input.effects.some((effect) => effect.request.type === "terminal.cleanup")
          )
            return yield* new CheckoutError({ reason: "identity" });
          if (legacy !== undefined) {
            const previous = yield* legacyStorage.readLegacyReceipt(input.commandId);
            if (previous !== undefined) {
              yield* legacyStorage.assertBinding(legacy.binding);
              if (legacy.mutation.kind === "delete")
                yield* LegacyDecision.assertDeleteReplay(legacyStorage, legacy.mutation.command);
              else if (previous.domain !== "lifecycle")
                return yield* new LegacyStorageError({ reason: "legacy_command_domain_conflict" });
              return {
                receipt: previous.receipt,
                storedEvents: yield* legacyStorage.readLifecycleByCommandId(input.commandId),
                outcomes: [],
                committed: false as const,
                cancelledEffectIds: [],
              };
            }
          }
          if (
            input.scopedStopSequence !== undefined &&
            (yield* eventStore.latestSequence({ threadId: input.threadId })) !==
              input.scopedStopSequence
          )
            return yield* new EventSinkWriteError({
              commandId: input.commandId,
              eventCount: input.events.length,
              cause: "Task-owned Stop changed before commit.",
            });
          yield* delegatedLaunchFences.check(input.commandType, input.commandId, input.threadId);
          if (legacy === undefined) yield* legacyStorage.assertUnreserved(input.commandId);
          else {
            yield* LegacyTransaction.validate(legacyStorage, legacy, input.events);
            if (
              legacy.mutation.kind === "release" &&
              legacy.mutation.policy.dispatchGuard !== undefined
            ) {
              const runId = legacy.mutation.policy.runId;
              const run = runId === undefined ? undefined : yield* legacyStorage.readRun(runId);
              if (run === undefined)
                return yield* new LegacyStorageError({ reason: "legacy_release_run_unavailable" });
              yield* validateLegacyGuard({
                type: "prepared-run.release",
                commandId: input.commandId,
                threadId: input.threadId,
                runId: run.run.id,
                dispatchGuard: legacy.mutation.policy.dispatchGuard,
                modelSelection: run.run.modelSelection,
              });
            }
            if (legacy.mutation.kind === "delete") {
              const projection = yield* LegacyDecision.withRetainedRecords(
                projectionStore,
                legacyStorage,
              ).getThreadProjection(input.threadId);
              const effects = yield* effectOutbox.listByThreadId(input.threadId);
              if (
                legacy.deletionTarget === undefined ||
                legacy.deletionTarget !== canonicalLegacyPayload({ projection, effects })
              )
                return yield* new LegacyStorageError({ reason: "legacy_delete_target_changed" });
            }
          }
          let originalRemoteSend: Effect.Success<ReturnType<typeof remoteSendReceipts.forCommit>>;
          if (input.remoteSend !== undefined) {
            const capture = input.remoteSend;
            if (
              input.commandType !== "message.dispatch" ||
              capture.commandId !== input.commandId ||
              capture.threadId !== input.threadId
            )
              return yield* new RemoteSendReceipts.RemoteSendReceiptError({
                reason: "acceptance_envelope_conflict",
              });
            originalRemoteSend = yield* remoteSendReceipts.forCommit(capture);
            const target = yield* projectionStore.getThread(input.threadId);
            yield* RemoteSendReceipts.assertTargetBirth(capture, target.createdAt);
          }
          yield* runtimeStops.assertIdentity(input.commandId, input.runtimeStop);
          if (input.runtimeStop !== undefined) {
            if (
              input.commandType !== "provider-session.detach" ||
              input.threadId !== input.runtimeStop.identity.request.threadId ||
              input.effects.length !== 1 ||
              input.effects[0]?.request.type !== "provider-session.detach" ||
              input.effects[0].request.runtimeStopCommandId !== input.commandId
            )
              return yield* new RuntimeStop.RuntimeStopError({
                reason: "stop_acceptance_envelope_conflict",
              });
            yield* input.runtimeStop.revalidate;
          }
          if (
            input.effects.some(
              (effect) =>
                effect.nativeCreationExecutionReference !== undefined &&
                (input.nativeCreation === undefined ||
                  effect.commandId !== input.commandId ||
                  effect.threadId !== input.threadId ||
                  effect.nativeCreationExecutionReference.claimId !==
                    input.nativeCreation.claimId ||
                  effect.nativeCreationExecutionReference.stageCommandId !== input.commandId ||
                  effect.nativeCreationExecutionReference.effectId !== effect.id),
            ) ||
            (input.nativeCreation !== undefined &&
              input.effects.some(
                (effect) =>
                  effect.request.type === "provider-turn.start" &&
                  effect.nativeCreationExecutionReference === undefined,
              ))
          )
            return yield* new NativeCreationRepository.NativeCreationRepositoryError({
              code: "unresolved_claim",
              message: "Native queued effect differs from its acceptance envelope.",
            });
          const choice = yield* importedHistoryCommit.reserve(input);
          const publicCommand = legacy === undefined && input.nativeCreation === undefined;
          const assertAutoLaunch = Effect.gen(function* () {
            const decision = yield* autoAccountBindings.readLaunch(input.commandId);
            if (
              decision !== undefined &&
              (decision.refusal !== null || !matchesAutoLaunch(input.autoLaunch?.request, decision))
            )
              return yield* new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: 0,
                cause: "The command belongs to a different or refused Auto launch.",
              });
          });
          if (publicCommand && input.commandType === "thread.create") yield* assertAutoLaunch;
          yield* assertKeyedLaunchOwner(input);
          const reservation = privateDelete
            ? undefined
            : yield* CheckoutCommit.reserveCommand(
                sql,
                commandReceipts,
                {
                  commandId: input.commandId,
                  threadId: input.threadId,
                  commandType: input.commandType,
                  acceptedAt: input.acceptedAt,
                  resultSequence: 0,
                  status: "accepted",
                  error: null,
                },
                ordinary,
              );
          if (!privateDelete && reservation === undefined) {
            // A raced new preparation must roll back its bridge, never acknowledge
            // a second local acceptance under somebody else's existing receipt.
            if (ordinary !== undefined) return yield* new CheckoutError({ reason: "replay" });
            if (input.remoteSend !== undefined && originalRemoteSend === undefined)
              return yield* new RemoteSendReceipts.RemoteSendReceiptError({
                reason: "accepted_receipt_unavailable",
              });
            const existing = yield* existingCommandResult(input.commandId);
            if (
              publicCommand &&
              input.commandType !== "thread.create" &&
              existing.receipt.commandType === "thread.create"
            )
              yield* assertAutoLaunch;
            if (input.providerConversationReselection !== undefined)
              yield* input.providerConversationReselection.revalidate(input, existing);
            yield* importedHistoryCommit.replay(input, choice, existing.receipt);
            if (input.nativeCreation !== undefined) {
              const boundary = existing.storedEvents.at(-1);
              if (
                Option.isNone(nativeCreation) ||
                nativeCreation.value.recordExecutionAcceptance === undefined ||
                boundary === undefined ||
                existing.receipt.threadId !== input.threadId ||
                existing.receipt.commandType !== input.commandType ||
                existing.receipt.status !== "accepted"
              )
                return yield* new NativeCreationRepository.NativeCreationRepositoryError({
                  code: "unresolved_claim",
                  message: "Native receipt retry has no original native acceptance owner.",
                });
              yield* nativeCreation.value.recordExecutionAcceptance({
                ...input.nativeCreation,
                eventId: boundary.event.id,
                sequence: boundary.sequence,
              });
            }
            return { ...existing, committed: false as const, cancelledEffectIds: [] };
          }
          if (originalRemoteSend !== undefined)
            return yield* new RemoteSendReceipts.RemoteSendReceiptError({
              reason: "accepted_receipt_replay_required",
            });
          if (input.accountLaunchWorkspace !== undefined && input.autoLaunch === undefined) {
            const creation = input.events.find((event) => event.type === "thread.created");
            const target =
              input.commandType === "thread.create" ||
              input.commandType === "delegated_task.request"
                ? creation?.payload
                : yield* projectionStore.findThread(input.threadId);
            const run = input.events.find(
              (event) => event.type === "run.created" && event.threadId === target?.id,
            );
            const preparation =
              run?.type === "run.created" ? run.payload.workspacePreparation : undefined;
            const worktreePath =
              preparation === undefined
                ? target?.worktreePath
                : preparation.type === "existing_worktree"
                  ? preparation.worktreePath
                  : preparation.type === "root" || preparation.type === "worktree"
                    ? null
                    : undefined;
            const project = target ? yield* projectStore.get(target.projectId) : Option.none();
            if (
              worktreePath !== input.accountLaunchWorkspace.worktreePath ||
              (target?.worktreePath !== input.accountLaunchWorkspace.worktreePath &&
                !(
                  input.commandType === "delegated_task.request" &&
                  target?.worktreePath === null &&
                  preparation?.type === "existing_worktree"
                )) ||
              Option.isNone(project) ||
              project.value.workspaceRoot !== input.accountLaunchWorkspace.projectRoot ||
              !(yield* isPhysicalLaunchWorkspaceCurrent(input.accountLaunchWorkspace))
            )
              return yield* new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: 0,
                cause: "The Auto launch workspace changed before command acceptance.",
              });
          }
          if (choice !== undefined && choice.rejectionReason !== null) {
            const receipt: CommandReceiptStore.CommandReceiptV2 = {
              commandId: input.commandId,
              threadId: input.threadId,
              commandType: input.commandType,
              acceptedAt: input.acceptedAt,
              resultSequence: 0,
              status: "rejected",
              error: choice.rejectionReason,
            };
            yield* commandReceipts.upsert(receipt);
            yield* importedHistoryCommit.reject(input, choice);
            return {
              receipt,
              storedEvents: [],
              outcomes: [],
              committed: true as const,
              cancelledEffectIds: [],
            };
          }
          const automaticDispatchStillAllowed = Effect.gen(function* () {
            if (input.commandType !== "message.dispatch") return true;
            const continuation = input.events.find(
              (event) =>
                event.type === "run.created" &&
                event.threadId === input.threadId &&
                event.payload.restartContinuationOfRunId !== undefined,
            );
            const restartedFrom =
              continuation?.type === "run.created"
                ? continuation.payload.restartContinuationOfRunId
                : undefined;
            if (input.usageLimitContinuation !== undefined) {
              const recovery = (yield* projectionStore.getThread(input.threadId)).limitRecovery;
              if (
                !recovery?.autoResume ||
                recovery.runId !== input.usageLimitContinuation.runId ||
                recovery.requestId !== input.usageLimitContinuation.requestId ||
                (input.usageLimitClaim === undefined && (yield* usageRecovery.available))
              )
                return false;
            }
            const steerSource = input.steerFollowUpOfRunId;
            return !(
              (restartedFrom !== undefined &&
                (yield* admitsRestartContinuation(sql, input.threadId, restartedFrom)).length ===
                  0) ||
              (steerSource !== undefined &&
                ((yield* runtimeStops.hasRunFence(input.threadId, steerSource)) ||
                  (yield* runtimeStops.hasAttributedRunStop(input.threadId, steerSource)) ||
                  // Jones: a workspace change is not a Stop. Planning decides what it drops.
                  (yield* projectionStore.getThreadRecords(input.threadId, ["turnItems"], {
                    turnItemTypes: ["run_interrupt_request"],
                    turnItemRunIds: [steerSource],
                  })).turnItems.some(WorkspaceInterrupt.isStopRequest)))
            );
          });
          if (
            (input.automaticSettlement === true ||
              input.selfSettlementRevalidate !== undefined ||
              (ordinaryCommand?.type === "thread.settle" &&
                GuardHolds.agentSettlement in ordinaryCommand)) &&
            (yield* GuardHolds.blocksSettlement(tables, input.threadId))
          )
            return yield* new EventSinkWriteError({
              commandId: input.commandId,
              eventCount: input.events.length,
              cause: "The thread is waiting for a destructive approval.",
            });
          const prDecision =
            input.automaticSettlement === true && input.commandType === "thread.auto-settle"
              ? input.pullRequestSettlement
              : undefined;
          if (input.automaticSettlement === true) {
            if (
              prDecision !== undefined &&
              (yield* eventStore.latestSequence({ threadId: input.threadId })) !==
                prDecision.sequence
            )
              return yield* new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: input.events.length,
                cause: "The thread changed before pull request settlement.",
              });
            const hold = yield* usageRecovery.store.getOpenForThread(input.threadId);
            if (hold !== null)
              return yield* new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: input.events.length,
                cause: autoSettlementRecoveryReason(hold.reason ?? hold.state),
              });
          }
          const claim = input.usageLimitClaim;
          const currentWake =
            input.wakeDeliveryStillCurrent === undefined || (yield* input.wakeDeliveryStillCurrent);
          const canDispatch = currentWake && (yield* automaticDispatchStillAllowed);
          const plannedSuccessor =
            claim?.kind !== "deadline" ||
            input.events.some(
              (event) => event.type === "run.created" && event.threadId === input.threadId,
            );
          const lostClaim =
            canDispatch &&
            claim !== undefined &&
            plannedSuccessor &&
            !(yield* usageRecovery.claim(claim, input));
          if (lostClaim && claim?.kind !== "deadline")
            return yield* new EventSinkWriteError({
              commandId: input.commandId,
              eventCount: input.events.length,
              cause: "The usage-limit recovery generation can no longer admit this continuation.",
            });
          if (!currentWake || !canDispatch || lostClaim) {
            // Stop may commit after planning. Settle the automatic request
            // without admitting its proposed runs or effects.
            const receipt: CommandReceiptStore.CommandReceiptV2 = {
              commandId: input.commandId,
              threadId: input.threadId,
              commandType: input.commandType,
              acceptedAt: input.acceptedAt,
              resultSequence: yield* eventStore.latestSequence({ threadId: input.threadId }),
              status: "accepted",
              error: null,
            };
            yield* commandReceipts.upsert(receipt);
            return {
              receipt,
              storedEvents: [],
              outcomes: [],
              committed: true as const,
              cancelledEffectIds: [],
            };
          }
          if (input.selfSettlementRevalidate !== undefined) yield* input.selfSettlementRevalidate;
          if (input.queuedActionBasis !== undefined) {
            const rejection = yield* QueuedAction.rejectionReason(
              sql,
              projectionStore,
              runtimeStops,
              input.threadId,
              input.queuedActionBasis,
            );
            if (rejection !== undefined)
              return yield* new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: input.events.length,
                cause: rejection,
              });
          }

          if (input.queueAdvanceRevalidate !== undefined) yield* input.queueAdvanceRevalidate;

          // Maintenance can purge a deleted source. Only a fork can reuse a run
          // still shown by another live fork. A merge-back needs a live source.
          if (input.commandType === "thread.fork" || input.commandType === "thread.merge_back") {
            for (const event of input.events) {
              let sourceId: ThreadId;
              let forkRunId: RunId | undefined;
              if (input.commandType === "thread.fork") {
                if (event.type !== "thread.created" || event.payload.forkedFrom?.type !== "run")
                  continue;
                sourceId = event.payload.forkedFrom.threadId;
                forkRunId = event.payload.forkedFrom.runId;
              } else {
                if (
                  event.type !== "context-transfer.created" ||
                  event.payload.type !== "merge_back"
                )
                  continue;
                sourceId = event.payload.sourceThreadId;
              }
              const source = yield* sql`
                SELECT 1 FROM orchestration_v2_projection_threads
                WHERE thread_id = ${sourceId} AND deleted_at IS NULL
              `;
              if (
                source.length === 0 &&
                (forkRunId === undefined ||
                  !(yield* projectionStore.isRunShownByLiveFork(sourceId, forkRunId)))
              ) {
                const receipt: CommandReceiptStore.CommandReceiptV2 = {
                  commandId: input.commandId,
                  threadId: input.threadId,
                  commandType: input.commandType,
                  acceptedAt: input.acceptedAt,
                  resultSequence: yield* eventStore.latestSequence({ threadId: input.threadId }),
                  status: "rejected",
                  error:
                    input.commandType === "thread.fork"
                      ? "Cannot fork a missing or deleted thread."
                      : "Cannot merge back from a missing or deleted thread.",
                };
                yield* commandReceipts.upsert(receipt);
                return {
                  receipt,
                  storedEvents: [],
                  committed: false as const,
                  cancelledEffectIds: [],
                };
              }
            }
          }

          if (input.threadSelfConfiguration !== undefined)
            input = { ...input, events: yield* input.threadSelfConfiguration.revalidate() };
          if (input.codexFailover?.revalidate)
            input = { ...input, events: yield* input.codexFailover.revalidate(input) };
          if (input.providerConversationReselection !== undefined)
            yield* input.providerConversationReselection.revalidate(input);
          if (input.taskContinuation !== undefined) yield* input.taskContinuation.accept(input);
          yield* WorkspaceLifecycle.validateCommand(input.ordinaryCheckoutCommand, input.events);
          if (
            (input.commandType === "message.dispatch" || input.commandType === "thread.create") &&
            Option.isSome(startRefusals)
          )
            yield* startRefusals.value.admit(input.events);
          const runId = input.updateDelegatedCompletionOnlyRunId;
          const events =
            input.commandType === "thread.background-work.settle"
              ? yield* Effect.forEach(input.events, keepStoredGoal)
              : input.events;
          const normalized = yield* normalizeEvents(
            runId === undefined
              ? events
              : yield* updateDelegatedCompletionOnly(events, (id) => id === runId),
          );
          if (prDecision?.verifiedState != null) {
            // Keep the settlement itself at the stream head for restore and history pruning.
            const index = normalized.findIndex(
              (event) => event.type === "thread.settled" && event.threadId === input.threadId,
            );
            if (index >= 0) {
              const notice = yield* settlementNotice(
                input.commandId,
                normalized[index]!,
                prDecision.verifiedState,
                turnItemPositions.allocate,
              );
              normalized.splice(index, 0, notice);
            }
          }
          if (ordinary !== undefined && Option.isSome(checkoutIntent)) {
            if (
              planDigests({ events: normalized, effects: input.effects }).authority !==
              planDigests(ordinary.plan).authority
            )
              return yield* new CheckoutError({ reason: "stale" });
            yield* checkoutIntent.value.validate(ordinary);
          }
          const storedEvents = yield* eventStore
            .append({
              commandId: input.commandId,
              events: normalized,
            })
            .pipe(Effect.map((stored) => stored.filter(isPublicStoredOrchestrationEvent)));
          // A Stop that changes nothing can still queue the stop of its delegated tasks.
          const sequence =
            storedEvents.at(-1)?.sequence ??
            (yield* eventStore.latestSequence({ threadId: input.threadId }));
          if (sequence === undefined) {
            return yield* Effect.die(
              new Error(`Command ${input.commandId} produced no orchestration events.`),
            );
          }
          const outcomes = yield* applyStoredEvents(storedEvents, {
            commandType: input.commandType,
          });
          yield* requestCancellations.record(input.commandType, storedEvents);
          if (input.usageLimitChoice === true && !(yield* usageRecovery.applyChoice(input)))
            return yield* new EventSinkWriteError({
              commandId: input.commandId,
              eventCount: input.events.length,
              cause: "The usage-limit recovery generation changed before it could be armed.",
            });
          if (input.commandType === "thread.stop")
            yield* usageRecovery.store.stopThread(
              input.threadId,
              input.acceptedAt,
              input.scopedStop?.runIds,
            );
          if (
            input.resultRequest !== undefined &&
            ((input.commandType !== "message.dispatch" && input.commandType !== "thread.create") ||
              input.resultRequest.commandId !== input.commandId ||
              input.resultRequest.targetThreadId !== input.threadId ||
              !storedEvents.some(
                ({ event }) =>
                  event.type === "message.updated" &&
                  event.payload.id === input.resultRequest!.messageId,
              ))
          )
            return yield* new EventSinkWriteError({
              commandId: input.commandId,
              eventCount: storedEvents.length,
              cause: new Error("Result request does not belong to this accepted message."),
            });
          if (
            input.dependencyWake !== undefined &&
            ((input.commandType !== "message.dispatch" && input.commandType !== "thread.create") ||
              input.dependencyWake.waiterThreadId !== input.threadId ||
              !storedEvents.some(
                ({ event }) =>
                  event.type === "message.updated" &&
                  event.payload.id === input.dependencyWake!.messageId,
              ))
          )
            return yield* new EventSinkWriteError({
              commandId: input.commandId,
              eventCount: storedEvents.length,
              cause: new Error("Dependency wake does not belong to this accepted message."),
            });
          if (input.resultRequest !== undefined) yield* dependencies.open(input.resultRequest);
          if (input.dependencyWake !== undefined)
            yield* dependencies.admitWake(input.dependencyWake);
          // A completed child can accept Stop without producing another event. Resolve its
          // original child binding inside the same receipt transaction before releasing duties.
          if (
            storedEvents.length === 0 &&
            input.commandType === "subagent.stop" &&
            ordinaryCommand?.type === "subagent.stop" &&
            ordinaryCommand.commandId === input.commandId
          ) {
            const stopCommand = (yield* decodedCommand(ordinaryCommand)).command;
            if (stopCommand.type === "subagent.stop" && stopCommand.threadId === input.threadId) {
              const records = yield* projectionStore.getThreadRecords(input.threadId, [
                "subagents",
              ]);
              const childThreadId = records.subagents.find(
                (task) => task.id === stopCommand.subagentId,
              )?.childThreadId;
              if (childThreadId != null) yield* dependencies.release(childThreadId);
            }
          }
          const receiptCommandType =
            input.scopedStopSequence === undefined ? input.commandType : TASK_OWNED_STOP_RECEIPT;
          if (input.scopedStop !== undefined)
            yield* dependencies.releaseRunWaits(input.threadId, input.scopedStop.runIds);
          yield* acceptDependencyEvents(
            dependencies,
            storedEvents.map((stored) => stored.event),
            { commandType: receiptCommandType, threadId: input.threadId },
            false,
          );
          if (input.threadTitle !== undefined) yield* input.threadTitle.accept;
          if (input.codexFailover?.accept) yield* input.codexFailover.accept(input);
          if (input.selfSettlementProjectRemaining !== undefined)
            yield* recordSelfSettlementProjectRemaining(
              sql,
              tables,
              input,
              input.selfSettlementProjectRemaining,
            );
          if (input.remoteSend !== undefined) {
            const records = yield* projectionStore.getThreadRecords(
              input.threadId,
              ["runs", "turnItems"],
              { turnItemTypes: ["user_message"] },
            );
            let sent = yield* RemoteSendReceipts.acceptedResult(input.remoteSend, {
              events: storedEvents.map(({ event }) => event),
              ...records,
            });
            const dependency =
              input.resultRequest?.localDependency === undefined
                ? undefined
                : yield* dependencies.get(input.resultRequest.localDependency.dependencyId);
            if (
              input.remoteSend.dependency !== undefined &&
              (dependency === undefined ||
                input.remoteSend.dependency.dependencyId !== dependency.dependencyId ||
                input.remoteSend.dependency.requestId !== dependency.requestId ||
                input.remoteSend.dependency.state !== dependency.state)
            )
              return yield* new RemoteSendReceipts.RemoteSendReceiptError({
                reason: "accepted_dependency_binding_conflict",
              });
            if (dependency !== undefined)
              sent = {
                ...sent,
                dependency: {
                  dependencyId: dependency.dependencyId,
                  requestId: dependency.requestId,
                  state: dependency.state,
                },
              };
            yield* remoteSendReceipts.record(input.remoteSend, sent);
          }
          const cancelledEffectIds = yield* cancelUnsettledEffects(
            input.threadId,
            input.cancelUnsettledEffects,
          );
          yield* enqueueEffects(
            input.effects,
            storedEvents.map((stored) => stored.event),
          );
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: receiptCommandType,
            acceptedAt: input.acceptedAt,
            resultSequence: sequence,
            status: "accepted",
            error: null,
          };
          if (
            privateDelete &&
            (input.nativeCreation !== undefined ||
              (Option.isSome(checkoutIntent) && ordinary === undefined))
          )
            return yield* new CheckoutError({ reason: "unavailable" });
          const acceptance =
            legacy?.mutation.kind === "delete"
              ? yield* CheckoutCommit.reserveLegacyDeleteCommand(
                  sql,
                  legacy.binding,
                  receipt,
                  legacy.mutation.command,
                  ordinary,
                  { storedEvents, effects: input.effects },
                )
              : reservation;
          if (privateDelete && acceptance === undefined)
            return yield* new LegacyStorageError({
              reason: "legacy_delete_reservation_unavailable",
            });
          if (!privateDelete) {
            yield* commandReceipts.upsert(receipt);
            if (input.questionAnswer !== undefined)
              yield* questionAnswers.record(
                input.questionAnswer,
                sequence,
                startedAnswer(storedEvents),
              );
            if (input.scopedStop !== undefined)
              yield* taskStops.record({
                ...input.scopedStop,
                commandId: input.commandId,
                threadId: input.threadId,
                effectCount: input.effects.filter(({ request }) => isTaskStopEffect(request.type))
                  .length,
              });
            yield* captureSettlementProof(receipt, storedEvents);
            if (recordPreparedCheckout !== undefined)
              yield* recordPreparedCheckout({ receipt, storedEvents });
          }
          if (legacy !== undefined)
            yield* LegacyTransaction.record(legacyStorage, legacy, receipt, storedEvents);
          if (
            legacy?.mutation.kind === "delete" &&
            legacy.mutation.command.type === "legacy-bootstrap.guard-rejection-delete" &&
            legacy.mutation.command.legacyOwnedControl !== undefined
          ) {
            const writer = yield* legacyStorage.forTransaction;
            yield* writer.createTerminalCleanup({
              effectId: `effect:${input.commandId}:terminal.cleanup`,
              commandId: input.commandId,
              threadId: input.threadId,
              control: legacy.mutation.command.legacyOwnedControl,
            });
          }
          if (input.idleWorktreeAdmission !== undefined)
            yield* idleWorktreeAdmission.accept({
              ...input,
              intent: input.idleWorktreeAdmission,
            });
          if (ordinary !== undefined && Option.isSome(checkoutIntent))
            yield* acceptance!.withAuthority(
              { receipt, storedEvents, effects: input.effects },
              checkoutIntent.value.accept(ordinary, {
                receipt,
                storedEvents,
                effects: input.effects,
              }),
            );
          yield* importedHistoryCommit.accept(input, choice);
          if (input.nativeCreation !== undefined) {
            const boundary = storedEvents.at(-1);
            if (
              Option.isNone(nativeCreation) ||
              nativeCreation.value.recordExecutionAcceptance === undefined ||
              input.nativeCreation.command.commandId !== input.commandId ||
              !("threadId" in input.nativeCreation.command) ||
              input.nativeCreation.command.threadId !== input.threadId ||
              input.nativeCreation.command.type !== input.commandType ||
              boundary === undefined
            )
              return yield* new NativeCreationRepository.NativeCreationRepositoryError({
                code: "unresolved_claim",
                message:
                  "Native acceptance owner is unavailable or differs from the accepted command.",
              });
            yield* nativeCreation.value.recordExecutionAcceptance({
              ...input.nativeCreation,
              eventId: boundary.event.id,
              sequence,
            });
          }
          if (input.runtimeStop !== undefined) yield* runtimeStops.record(input.runtimeStop);
          if (input.autoAccountBinding !== undefined)
            yield* autoAccountBindings.commit(
              input.autoAccountBinding,
              input.events.filter((event) => event.type === "thread.created"),
            );
          const preparationWorkspace = input.autoLaunch?.workspace ?? input.accountLaunchWorkspace;
          if (preparationWorkspace !== undefined) {
            const createdThread = input.events.find((event) => event.type === "thread.created");
            const targetThreadId = createdThread?.threadId ?? input.threadId;
            const firstRun = input.events.find(
              (event) => event.type === "run.created" && event.threadId === targetThreadId,
            );
            if (
              firstRun?.type === "run.created" &&
              firstRun.payload.workspacePreparation !== undefined
            )
              yield* autoAccountBindings.recordPreparationWorkspace(
                targetThreadId,
                firstRun.payload.id,
                preparationWorkspace,
              );
          }
          if (input.autoLaunch !== undefined) {
            const { request, workspace } = input.autoLaunch;
            const creation = input.events.find(
              (event) => event.type === "thread.created" && event.threadId === input.threadId,
            );
            const project = yield* projectStore.get(request.projectId);
            if (
              !publicCommand ||
              isReservedAutoLaunchCommand(input.commandId) ||
              input.commandType !== "thread.create" ||
              creation?.type !== "thread.created" ||
              input.autoAccountBinding === undefined ||
              input.commandId !== request.commandId ||
              creation.payload.projectId !== request.projectId ||
              (request.threadId !== undefined && request.threadId !== input.threadId) ||
              creation.payload.worktreePath !== workspace.worktreePath ||
              Option.isNone(project) ||
              project.value.workspaceRoot !== workspace.projectRoot ||
              !(yield* isPhysicalLaunchWorkspaceCurrent(workspace))
            )
              return yield* new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: 0,
                cause: "Auto launch does not match the accepted project and workspace.",
              });
            yield* assertPublicNativeCommand(input.commandId);
            const run = input.events.find(
              (event) => event.type === "run.created" && event.threadId === input.threadId,
            );
            const firstMessage =
              run?.type === "run.created" &&
              input.events.some(
                (event) =>
                  event.type === "message.updated" &&
                  event.threadId === input.threadId &&
                  event.payload.role === "user" &&
                  event.payload.id === run.payload.userMessageId,
              )
                ? { messageId: run.payload.userMessageId, runId: run.payload.id }
                : null;
            yield* autoAccountBindings.recordLaunch(input.autoLaunch, input.threadId, null, {
              sequence: receipt.resultSequence,
              firstMessage,
            });
          }
          if (input.dispatcherRotation !== undefined)
            yield* commitRotation(input.dispatcherRotation, input.events).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );
          yield* ownerSelections.commit({
            threadId: input.threadId,
            commandId: input.commandId,
            sequence: receipt.resultSequence,
            events: input.events,
            record: input.ownerSelection,
            recordedAt: input.acceptedAt,
          });
          if (input.ownerSelection !== undefined)
            yield* codexFailoverStore.clearQueuedOverrides(
              input.threadId,
              DateTime.formatIso(input.acceptedAt),
            );

          if (input.settlementRestore !== undefined) {
            const restored = storedEvents.find(
              (stored) =>
                stored.event.type === "thread.unsettled" &&
                stored.event.threadId === input.threadId,
            );
            if (restored !== undefined)
              yield* settlementRestores.recordRestore({
                threadId: input.threadId,
                settleCommandId: input.settlementRestore.settleCommandId,
                restoreCommandId: input.commandId,
                restoredAt: restored.event.occurredAt,
                sequence: receipt.resultSequence,
              });
          }
          if (receipt.status === "accepted")
            yield* claudeStarts.stage(storedEvents, cancelledEffectIds);
          return { receipt, storedEvents, outcomes, committed: true as const, cancelledEffectIds };
        }),
        (result) =>
          Effect.gen(function* () {
            if (result.committed && result.receipt.status === "accepted") {
              historicalTerminals.rememberCommitted(input.effects, result.storedEvents);
            }
            // This publication callback runs only after the outer SQL commit.
            if (
              result.committed &&
              result.receipt.status === "accepted" &&
              input.legacyBootstrap?.mutation.kind === "delete" &&
              input.legacyBootstrap.mutation.command.type ===
                "legacy-bootstrap.guard-rejection-delete" &&
              input.legacyBootstrap.mutation.command.legacyOwnedControl !== undefined &&
              Option.isSome(legacyCleanup)
            )
              yield* legacyCleanup.value.wake;
            yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
            if (
              result.committed &&
              result.receipt.status === "accepted" &&
              input.effects.length > 0
            ) {
              yield* effectOutbox.notifyAvailable(
                EffectOutbox.lanesForEffects(input.effects),
                input.effects.length,
              );
            }
            if (result.committed) {
              yield* publishStoredEvents(result.storedEvents, result.outcomes);
              yield* captureCommittedProvenance(result.storedEvents.map((stored) => stored.event));
            }
          }),
        ordinary?.plan.localAcceptance === undefined
          ? undefined
          : {
              acceptance: ordinary.plan.localAcceptance,
              commandId: input.commandId,
              authorityRevision: planDigests(ordinary.plan).authority,
            },
        "command",
      );
      return {
        receipt: result.receipt,
        storedEvents: result.storedEvents,
        committed: result.committed,
        cancelledEffectCount: result.cancelledEffectIds.length,
      };
    });

    const commitLegacyPreflight: EventSinkV2Shape["commitLegacyPreflight"] = (input) =>
      commitThenPublish(
        [input.event.threadId],
        Effect.gen(function* () {
          const writer = yield* legacyStorage.forTransaction;
          return yield* writer.commitPreflight(input);
        }),
        () => Effect.void,
      ).pipe(
        Effect.mapError(
          (cause) => new EventSinkWriteError({ commandId: input.commandId, eventCount: 1, cause }),
        ),
      );

    const commitAutoLaunchRefusal = Effect.fn("EventSink.commitAutoLaunchRefusal")(function* (
      { request, workspace }: AutoLaunchCommit,
      message: string,
    ) {
      const { commandId, projectId, threadId } = request;
      // This outcome is for public launches only. Private command owners may reserve their
      // identifiers after this request arrives, so check both namespaces and live custody.
      if (
        isReservedAutoLaunchCommand(commandId) ||
        Option.isSome(yield* Effect.serviceOption(sql.transactionService))
      )
        return undefined;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* assertPublicNativeCommand(commandId);
          yield* legacyStorage.assertUnreserved(commandId);
          const project = yield* projectStore.get(projectId);
          if (
            Option.isNone(project) ||
            project.value.workspaceRoot !== workspace.projectRoot ||
            !(yield* isPhysicalLaunchWorkspaceCurrent(workspace))
          )
            return undefined;
          const prior = yield* autoAccountBindings.readLaunch(commandId);
          if (prior !== undefined) return prior;
          if (
            Option.isSome(yield* commandReceipts.getByCommandId(commandId)) ||
            Option.isSome(yield* commandReceipts.getProjectByCommandId(commandId)) ||
            (threadId !== undefined && (yield* projectionStore.findThread(threadId)) !== null)
          )
            return undefined;
          yield* autoAccountBindings.recordLaunch(
            { request, workspace },
            threadId ?? null,
            message,
          );
          return {
            ...workspace,
            projectId,
            threadId: threadId ?? null,
            digest: request.digest,
            refusal: message,
          };
        }),
      );
    });

    const commitRejectedCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedCommand"]>[0]) {
      const result = yield* commitThenPublish(
        [input.threadId, ...projectedThreadIds(input.legacyGuardRejection?.events ?? [])],
        Effect.gen(function* () {
          if (input.legacyGuardRejection === undefined)
            yield* legacyStorage.assertUnreserved(input.commandId);
          yield* assertKeyedLaunchOwner(input);
          const existing = yield* commandReceipts.getByCommandId(input.commandId);
          if (Option.isSome(existing))
            return {
              receipt: existing.value,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
              outcomes: [] as ReadonlyArray<RunOutcome>,
            };
          const legacy = input.legacyGuardRejection;
          if (input.autoLaunch !== undefined) {
            const { request, workspace } = input.autoLaunch;
            const project = yield* projectStore.get(request.projectId);
            if (
              legacy !== undefined ||
              input.commandType !== "thread.create" ||
              input.autoAccountBinding === undefined ||
              input.commandId !== request.commandId ||
              isReservedAutoLaunchCommand(input.commandId) ||
              (request.threadId !== undefined && request.threadId !== input.threadId) ||
              Option.isNone(project) ||
              project.value.workspaceRoot !== workspace.projectRoot ||
              !(yield* isPhysicalLaunchWorkspaceCurrent(workspace)) ||
              Option.isSome(yield* commandReceipts.getProjectByCommandId(input.commandId)) ||
              (yield* autoAccountBindings.readLaunch(input.commandId)) !== undefined
            )
              return yield* new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: 0,
                cause: "The Auto launch refusal does not own this command and workspace.",
              });
            yield* assertPublicNativeCommand(input.commandId);
          }
          if (legacy !== undefined)
            yield* LegacyTransaction.validate(
              legacyStorage,
              legacy.context,
              legacy.events,
              "rejected",
            );
          let events: ReadonlyArray<OrchestrationV2DomainEvent> = [];
          if (legacy !== undefined) {
            const last = legacy.events.at(-1);
            const decision =
              last?.type === "run.updated" ? last.payload.legacyReleaseDecision : undefined;
            const policy = decision?.policy;
            const invalid = () =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: legacy.events.length,
                cause: "Legacy guard rejection has no exact authenticated birth and current run.",
              });
            if (
              !isDispatchGuardRejected(legacy.rejection) ||
              legacy.rejection.observed === undefined ||
              input.commandType !== "prepared-run.release" ||
              last?.type !== "run.updated" ||
              decision === undefined ||
              policy === undefined ||
              input.commandId !== policy.releaseCommandId ||
              input.threadId !== policy.threadId ||
              last.threadId !== input.threadId ||
              last.runId !== policy.runId ||
              last.payload.id !== policy.runId ||
              last.payload.userMessageId !== policy.messageId ||
              last.id !== decision.evidenceEventId ||
              decision.reason !== legacy.rejection.reason ||
              canonicalLegacyPayload(decision.observed) !==
                canonicalLegacyPayload(legacy.rejection.observed) ||
              canonicalLegacyPayload(decision.guard) !==
                canonicalLegacyPayload(policy.dispatchGuard)
            )
              return yield* invalid();
            const collect = (commandId: CommandId) =>
              Stream.fromEffect(legacyStorage.readLifecycleByCommandId(commandId)).pipe(
                Stream.flatMap(Stream.fromIterable),
                Stream.filter(isPublicStoredOrchestrationEvent),
                Stream.runCollect,
                Effect.map((stored) => Array.from(stored)),
              );
            const proof = legacyBootstrapBirth({
              policy,
              claimEvents: yield* collect(policy.createCommandId),
              birthEvents: yield* collect(policy.birthCommandId),
            });
            const claim = yield* commandReceipts.getByCommandId(policy.createCommandId);
            const birth = yield* commandReceipts.getByCommandId(policy.birthCommandId);
            const projection = yield* LegacyDecision.withRetainedRecords(
              projectionStore,
              legacyStorage,
            ).getThreadRecords(input.threadId, ["runs", "attempts", "nodes", "turnItems"]);
            const current = projection.runs.find((run) => run.id === policy.runId);
            if (
              proof.type !== "valid" ||
              proof.claimEventId !== decision.claimEventId ||
              proof.claimSequence !== decision.claimSequence ||
              proof.birthEventId !== decision.birthEventId ||
              proof.sequence !== decision.birthSequence ||
              Option.isNone(claim) ||
              Option.isNone(birth) ||
              claim.value.status !== "accepted" ||
              birth.value.status !== "accepted" ||
              claim.value.threadId !== policy.threadId ||
              birth.value.threadId !== policy.threadId ||
              claim.value.commandType !==
                (policy.ownsNewThread ? "thread.create" : "thread.metadata.update") ||
              birth.value.commandType !== "message.dispatch" ||
              claim.value.resultSequence !== decision.claimReceiptSequence ||
              birth.value.resultSequence !== decision.birthReceiptSequence ||
              current?.status !== "preparing" ||
              current.legacyBootstrap === undefined ||
              !sameLegacyBootstrapPolicy(current.legacyBootstrap, policy) ||
              canonicalLegacyPayload(current) !==
                canonicalLegacyPayload({
                  ...last.payload,
                  legacyReleaseDecision: current.legacyReleaseDecision,
                  ...(policy.ownsNewThread
                    ? { status: current.status, completedAt: current.completedAt }
                    : {}),
                })
            )
              return yield* invalid();
            if (policy.ownsNewThread) {
              const [attemptEvent, nodeEvent, itemEvent] = legacy.events;
              const attempt = projection.attempts.find(
                (record) => record.id === current.activeAttemptId,
              );
              const node = projection.nodes.find((record) => record.id === current.rootNodeId);
              const item =
                itemEvent?.type === "turn-item.updated"
                  ? projection.turnItems.find(
                      (record) =>
                        record.id === itemEvent.payload.id &&
                        record.type === "command_execution" &&
                        record.input === "Preparing workspace" &&
                        record.runId === current.id,
                    )
                  : undefined;
              if (
                legacy.events.length !== 4 ||
                new Set(legacy.events.map((event) => event.id)).size !== 4 ||
                attemptEvent?.type !== "run-attempt.updated" ||
                nodeEvent?.type !== "node.updated" ||
                itemEvent?.type !== "turn-item.updated" ||
                itemEvent.payload.type !== "command_execution" ||
                attempt === undefined ||
                node === undefined ||
                item === undefined ||
                last.payload.status !== "failed" ||
                canonicalLegacyPayload(last.payload.completedAt) !==
                  canonicalLegacyPayload(input.rejectedAt) ||
                canonicalLegacyPayload(attemptEvent.payload) !==
                  canonicalLegacyPayload({
                    ...attempt,
                    status: "failed",
                    completedAt: input.rejectedAt,
                  }) ||
                canonicalLegacyPayload(nodeEvent.payload) !==
                  canonicalLegacyPayload({
                    ...node,
                    status: "failed",
                    completedAt: input.rejectedAt,
                  }) ||
                canonicalLegacyPayload(itemEvent.payload) !==
                  canonicalLegacyPayload({
                    ...item,
                    status: "failed",
                    title: "Dispatch guard rejected",
                    output: legacy.rejection.reason,
                    exitCode: undefined,
                    completedAt: input.rejectedAt,
                    updatedAt: input.rejectedAt,
                  }) ||
                legacy.events.some(
                  (event) =>
                    event.threadId !== policy.threadId ||
                    event.runId !== policy.runId ||
                    event.providerInstanceId !== current.providerInstanceId ||
                    canonicalLegacyPayload(event.occurredAt) !==
                      canonicalLegacyPayload(input.rejectedAt),
                )
              )
                return yield* invalid();
            } else if (legacy.events.length !== 1) return yield* invalid();
            events = legacy.events;
          }
          const reserved: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: 0,
            status: "rejected",
            error: input.error,
          };
          if (!(yield* commandReceipts.insertIfAbsent(reserved))) {
            return {
              receipt: (yield* existingCommandResult(input.commandId)).receipt,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
              outcomes: [] as ReadonlyArray<RunOutcome>,
            };
          }
          if (input.autoLaunch !== undefined)
            yield* autoAccountBindings.recordLaunch(
              input.autoLaunch,
              input.autoLaunch.request.threadId ?? null,
              "The server refused this Auto launch before starting the thread.",
            );
          const storedEvents =
            events.length === 0
              ? []
              : (yield* eventStore.append({
                  commandId: input.commandId,
                  events,
                })).filter(isPublicStoredOrchestrationEvent);
          const outcomes = yield* applyStoredEvents(storedEvents);
          const receipt = {
            ...reserved,
            resultSequence:
              storedEvents.at(-1)?.sequence ??
              (yield* eventStore.latestSequence({ threadId: input.threadId })),
          };
          yield* commandReceipts.upsert(receipt);
          if (input.remoteRejection !== undefined && legacy === undefined)
            yield* remoteSendReceipts.recordRejection(input.remoteRejection, receipt);
          yield* captureSettlementProof(receipt, storedEvents);
          if (legacy !== undefined)
            yield* LegacyTransaction.record(legacyStorage, legacy.context, receipt, storedEvents);
          return { receipt, storedEvents, outcomes };
        }),
        (committed) => publishStoredEvents(committed.storedEvents, committed.outcomes),
      );
      return result.receipt;
    });

    const usedByThreadCommand = (commandId: CommandId) =>
      Effect.fail(`Command ${commandId} was already used by a thread command.` as const);
    const existingProjectReceipt = (commandId: CommandId) =>
      commandReceipts.getProjectByCommandId(commandId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => usedByThreadCommand(commandId),
            onSome: Effect.succeed,
          }),
        ),
      );

    const assertProjectCommandUnreserved = Effect.fn("EventSink.assertProjectCommandUnreserved")(
      function* (commandId: CommandId, commandType: string) {
        yield* legacyStorage.assertUnreserved(commandId);
        yield* assertKeyedLaunchOwner({ commandId, commandType });
        if ((yield* autoAccountBindings.readLaunch(commandId)) !== undefined)
          return yield* new EventSinkWriteError({
            commandId,
            eventCount: 0,
            cause: "The command belongs to a thread launch.",
          });
      },
    );

    const commitProjectEvent = Effect.fnUntraced(function* (
      input: Parameters<EventSinkV2Shape["commitProjectCommand"]>[0],
    ) {
      const result = yield* commitThenPublish(
        [],
        Effect.gen(function* () {
          yield* assertProjectCommandUnreserved(input.commandId, input.commandType);
          const reserved: CommandReceiptStore.ProjectCommandReceiptV2 = {
            commandId: input.commandId,
            projectId: input.projectId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          };
          if (!(yield* commandReceipts.insertIfAbsent(reserved))) {
            return { receipt: yield* existingProjectReceipt(input.commandId), event: undefined };
          }
          const event = yield* eventStore.appendProjectEvent(input.event);
          yield* projectStore.apply(event);
          const receipt = { ...reserved, resultSequence: event.sequence };
          yield* commandReceipts.upsert(receipt);
          return { receipt, event };
        }),
        (result) =>
          result.event === undefined ? Effect.void : eventStore.publishCommitted([result.event]),
        undefined,
        "command",
      );
      return { receipt: result.receipt, committed: result.event !== undefined };
    });

    // Project locks don't serialize one command id sent for two projects, so without this both
    // could run beforeCommit and the one that loses the receipt would still have written.
    const beforeCommitLane = yield* Semaphore.make(1);

    const commitProjectCommandEffect = Effect.fn("orchestrationV2.EventSink.commitProjectCommand")(
      function* (input: Parameters<EventSinkV2Shape["commitProjectCommand"]>[0]) {
        const { beforeCommit } = input;
        if (beforeCommit === undefined) return yield* commitProjectEvent(input);
        return yield* beforeCommitLane.withPermit(
          Effect.gen(function* () {
            yield* assertProjectCommandUnreserved(input.commandId, input.commandType);
            const existing = yield* commandReceipts.getProjectByCommandId(input.commandId);
            if (Option.isSome(existing)) return { receipt: existing.value, committed: false };
            if (Option.isSome(yield* commandReceipts.getByCommandId(input.commandId))) {
              return yield* usedByThreadCommand(input.commandId);
            }
            if (beforeCommit === Effect.void) return yield* commitProjectEvent(input);
            return yield* RetirementEvents.withProjectRegistration(
              sql,
              input.event,
              beforeCommit.pipe(Effect.andThen(commitProjectEvent(input))),
            );
          }),
        );
      },
    );

    const commitRejectedProjectCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedProjectCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedProjectCommand"]>[0]) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* assertProjectCommandUnreserved(input.commandId, input.commandType);
          const receipt: CommandReceiptStore.ProjectCommandReceiptV2 = {
            commandId: input.commandId,
            projectId: input.projectId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: yield* eventStore.latestApplicationSequence,
            status: "rejected",
            error: input.error,
          };
          return (yield* commandReceipts.insertIfAbsent(receipt))
            ? receipt
            : yield* existingProjectReceipt(input.commandId);
        }),
      );
    });

    const catchUp = (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly threadId?: ThreadId;
      readonly eventType?: OrchestrationV2DomainEvent["type"];
    }): Stream.Stream<OrchestrationV2StoredEvent, unknown> => {
      const pageSize = 256;
      const loop = (afterSequence: number): Stream.Stream<OrchestrationV2StoredEvent, unknown> =>
        Stream.unwrap(
          eventStore
            .read({
              afterSequence,
              throughSequence: input.throughSequence,
              ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
              ...(input.eventType === undefined ? {} : { eventType: input.eventType }),
              limit: pageSize,
            })
            .pipe(
              Stream.runCollect,
              Effect.map((chunk) => Array.from(chunk)),
              Effect.map((events) => {
                if (events.length === 0) {
                  return Stream.empty;
                }
                const current = Stream.fromIterable(
                  events.filter(isPublicStoredOrchestrationEvent),
                );
                const last = events.at(-1)?.sequence ?? input.throughSequence;
                return events.length < pageSize || last >= input.throughSequence
                  ? current
                  : Stream.concat(current, loop(last));
              }),
            ),
        );
      return loop(input.afterSequence);
    };

    const stream = (input?: Parameters<EventSinkV2Shape["stream"]>[0]) => {
      const afterSequence = input?.afterSequence ?? 0;
      const reactor = input?.reactor;
      const matches = (stored: OrchestrationV2StoredEvent) =>
        (input?.threadId === undefined || stored.event.threadId === input.threadId) &&
        (input?.eventType === undefined || stored.event.type === input.eventType) &&
        (reactor === undefined || reactorEventStreamIncludes(reactor, stored));
      const replay = (throughSequence: number) =>
        catchUp({
          afterSequence,
          throughSequence,
          ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
        }).pipe(Stream.filter(matches));
      if (input?.throughSequence !== undefined) {
        const replayed = replay(input.throughSequence);
        return input.bounded === true
          ? replayed.pipe(Stream.map(projectStoredEventForWire))
          : replayed;
      }
      const subscribe = Effect.gen(function* () {
        if (input?.threadId !== undefined) {
          const channel = yield* RcMap.get(liveEventsByThread, input.threadId);
          return yield* PubSub.subscribe(channel);
        }
        if (input?.eventType === undefined) {
          return yield* PubSub.subscribe(
            reactor === undefined ? liveEvents : liveReactorEvents[reactor],
          );
        }
        let pubsub = liveEventsByType.get(input.eventType);
        if (pubsub === undefined) {
          const created = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
          pubsub = liveEventsByType.get(input.eventType) ?? created;
          liveEventsByType.set(input.eventType, pubsub);
        }
        return yield* PubSub.subscribe(pubsub);
      });
      if (input?.bounded === true) {
        return replayAndBufferProjectedLiveEvents({
          subscribe,
          latestSequence: eventStore.latestSequence(),
          afterSequence,
          filter: matches,
          replay,
          project: projectStoredEventForWire,
        });
      }
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* subscribe;
          const highWater = yield* eventStore.latestSequence();
          const fresh = Stream.fromSubscription(subscription).pipe(
            Stream.filter((stored) => stored.sequence > Math.max(highWater, afterSequence)),
          );
          // Unscoped subscriptions read a channel that already holds exactly what they match.
          const live =
            input?.threadId === undefined && input?.eventType === undefined
              ? fresh
              : fresh.pipe(Stream.filter(matches));
          return Stream.concat(replay(highWater), live);
        }),
      );
    };

    const commitThenPublish = Effect.fn("orchestrationV2.EventSink.commitThenPublish")(function* <
      A,
      E,
      R,
    >(
      threadIds: ReadonlyArray<ThreadId>,
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
      local?: {
        readonly acceptance: import("../jones/ordinaryCheckout/CheckoutPreparation.ts").LocalAcceptance;
        readonly commandId: CommandId;
        readonly authorityRevision: string;
      },
      priority: "command" | "background" = "background",
    ) {
      const batch = yield* CurrentProviderBatch;
      if (batch !== undefined) {
        if (local !== undefined) return yield* new CheckoutError({ reason: "unavailable" });
        const committed = yield* sql.withTransaction(
          transaction.pipe(Effect.provideService(SqlClient.SqlClient, sql)),
        );
        batch.publish.push(publish(committed));
        return committed;
      }
      // Only our batch owns a deferred publication lane for an existing transaction.
      // A savepoint cannot acknowledge a command before somebody else's outer COMMIT.
      if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
        return yield* new CheckoutError({ reason: "unavailable" });
      // The barrier waits for these threads' snapshots and keeps checkout custody on this fiber.
      return yield* coordinator.barrier(
        commitThenPublishNow(transaction, publish, local),
        threadIds,
        priority,
      );
    });

    const withProviderBatch: EventSinkV2Shape["withProviderBatch"] = Effect.fn(
      "orchestrationV2.EventSink.providerBatch",
    )(function* <A, E, R, E2, R2>(
      effect: Effect.Effect<A, E, R>,
      writeAfter?: (result: A) => Effect.Effect<void, E2, R2> | undefined,
    ) {
      if (writeAfter === undefined && (yield* CurrentProviderBatch) !== undefined)
        return yield* effect;
      if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
        return yield* new EventSinkWriteError({
          eventCount: 0,
          cause: new CheckoutError({ reason: "unavailable" }),
        });
      let batch: ProviderBatchPublication | undefined;
      const deferPublication = <B, F, Q>(work: Effect.Effect<B, F, Q>) => {
        const publication: ProviderBatchPublication = {
          publish: [],
          eventCount: 0,
          projection: {
            nodeReads: new Map(),
            threadTouches: new Map(),
            projectedSequence: undefined,
          },
        };
        batch = publication;
        return work.pipe(
          Effect.provideService(CurrentProviderBatch, publication),
          Effect.provideService(
            ProjectionStore.ProviderBatchProjectionState,
            publication.projection,
          ),
          Effect.tap(() => ProjectionStore.finishProviderBatch(sql, publication.projection)),
        );
      };
      const transaction =
        writeAfter === undefined
          ? deferPublication(effect)
          : Effect.tap(effect, (result) => {
              const followUp = writeAfter(result);
              return followUp === undefined ? Effect.void : deferPublication(followUp);
            });
      let started = false;
      const result = yield* commitThenPublishNow(
        // BEGIN goes out with the first statement, so run one before the body can start.
        sql`SELECT 1`.pipe(
          Effect.andThen(
            Effect.sync(() => {
              started = true;
            }),
          ),
          Effect.andThen(transaction),
        ),
        () =>
          batch === undefined || batch.publish.length === 0
            ? Effect.void
            : Effect.forEach(batch.publish, (publish) => publish, { discard: true }),
        undefined,
        writeAfter === undefined ? undefined : () => (batch?.publish.length ?? 0) > 0,
      ).pipe(
        // The transaction body may mutate run-local state. Retry only before it starts.
        Effect.retry({
          while: (cause) =>
            !started && SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError",
          times: 2,
        }),
        Effect.mapError((cause) =>
          SqlError.isSqlError(cause) || isSharedAdmissionError(cause)
            ? new EventSinkWriteError({ eventCount: batch?.eventCount ?? 0, cause })
            : cause,
        ),
      );
      if (batch !== undefined)
        yield* Effect.annotateCurrentSpan({
          "orchestration_v2.event_count": batch.eventCount,
          "orchestration_v2.batch_writes": batch.publish.length,
        });
      return result;
    });

    const coordinator = yield* ProviderCommitBatch.make(
      (work) =>
        withProviderBatch(work).pipe(
          Effect.mapError((cause) =>
            ProviderCommitBatch.isCommitBatchError(cause)
              ? cause
              : new ProviderCommitBatch.CommitBatchError({ cause }),
          ),
        ),
      yield* ProviderCommitBatch.enabled,
      // Each snapshot owns a savepoint and its deferred publications within the shared commit.
      Effect.fnUntraced(function* (
        work: Effect.Effect<void, ProviderCommitBatch.CommitBatchError>,
      ) {
        const batch = yield* CurrentProviderBatch;
        const publicationCount = batch?.publish.length ?? 0;
        const eventCount = batch?.eventCount ?? 0;
        const projectedSequence = batch?.projection.projectedSequence;
        const threadTouches = new Map(batch?.projection.threadTouches);
        return yield* sql.withTransaction(work).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (batch !== undefined) {
                batch.publish.length = publicationCount;
                batch.eventCount = eventCount;
                batch.projection.projectedSequence = projectedSequence;
                batch.projection.nodeReads.clear();
                batch.projection.threadTouches.clear();
                for (const [threadId, updatedAt] of threadTouches)
                  batch.projection.threadTouches.set(threadId, updatedAt);
              }
            }),
          ),
          Effect.mapError((cause) =>
            ProviderCommitBatch.isCommitBatchError(cause)
              ? cause
              : new ProviderCommitBatch.CommitBatchError({ cause }),
          ),
        );
      }),
      threadViewers.isViewed,
    );

    const eventSinkService: EventSinkV2Shape = EventSinkV2.of({
      claudeStarts,
      wasNeverOffered: taskStops.wasNeverOffered,
      idleWorktreeAdmission,
      supersededTerminalTrace,
      writeHistoricalTerminal: (input) => {
        const attempt = commitThenPublish(
          [input.threadId],
          Effect.gen(function* () {
            const committed = yield* historicalTerminals.readCommitted(input);
            if (committed === "unavailable")
              return yield* new EventSinkWriteError({ eventCount: 1 });
            // Return durable proof for the exact-object terminal drain without
            // publishing the original writer's committed event a second time.
            if (committed !== undefined)
              return {
                handled: true,
                persisted: true,
                deferred: false,
                readback: true,
                storedEvents: [committed].filter(isPublicStoredOrchestrationEvent),
                outcomes: [],
              };
            const selected = yield* historicalTerminals.select(input);
            if (selected === "ordinary")
              return { handled: false, deferred: false, storedEvents: [], outcomes: [] };
            if (HistoricalTerminalHistory.isHistoricalTerminalRejection(selected)) {
              yield* SupersededTerminalTrace.recordTerminalRejection(
                supersededTerminalTrace,
                input.event,
                selected.reason,
              );
              return {
                handled: true,
                deferred: selected.type === "deferred",
                storedEvents: [],
                outcomes: [],
              };
            }
            const storedEvents = (yield* eventStore.append({ events: [selected] })).filter(
              isPublicStoredOrchestrationEvent,
            );
            const outcomes = yield* applyStoredEvents(storedEvents);
            yield* taskStops.recordHistoricalTerminal(selected, input.event);
            const key = SupersededTerminalTrace.terminalKey(input.event);
            if (key !== undefined) supersededTerminalTrace.clear(key);
            return { handled: true, persisted: true, deferred: false, storedEvents, outcomes };
          }),
          (result) =>
            "readback" in result
              ? Effect.void
              : publishStoredEvents(result.storedEvents, result.outcomes),
        );
        // Even a no-write commit traverses the publication lane. Retry the DB
        // admission once after an earlier commit has installed its locator.
        return attempt.pipe(
          Effect.filterOrElse(
            (result) => !result.deferred,
            () => attempt,
          ),
          Effect.tapError(() =>
            SupersededTerminalTrace.recordTerminalRejection(
              supersededTerminalTrace,
              input.event,
              "write_error",
            ),
          ),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 1, cause })),
        );
      },

      readDeletionWorktreeRemovalStartForTarget: (threadId, target) =>
        deletionAdmission.readTarget(threadId, target).pipe(Effect.mapError(stopError)),
      startDeletionWorktreeRemoval: (input) =>
        deletionAdmission.start(input).pipe(Effect.mapError(stopError)),
      readDeletionWorktreeRemovalStart: (effectId) =>
        deletionAdmission.read(effectId).pipe(Effect.mapError(stopError)),
      revalidateDeletionWorktreeRemovalStart: (start, ordinal, rules, live) =>
        deletionAdmission.revalidate(start, ordinal, rules, live).pipe(Effect.mapError(stopError)),
      checkRetainedDeletionWorktreeRemovalStart: (start, ordinal, rules, live) =>
        deletionAdmission
          .checkRetained(start, ordinal, rules, live)
          .pipe(Effect.mapError(stopError)),
      qualifyDeletionWorktreeRemovalObservation: (observation) =>
        deletionAdmission.qualify(observation).pipe(Effect.mapError(stopError)),
      readStoppedRuntime: (provider) =>
        runtimeStops.readStoppedRuntime(provider).pipe(Effect.mapError(stopError)),
      hasStoppedRuntime: (binding) =>
        runtimeStops.hasStoppedRuntime(binding).pipe(Effect.mapError(stopError)),
      hasAttributedRuntimeStop: (threadId, runId) =>
        runtimeStops.hasAttributedRunStop(threadId, runId).pipe(Effect.mapError(stopError)),
      assertRuntimeStopStartAllowed: Effect.fn("EventSink.assertRuntimeStopStartAllowed")(
        function* (input: Parameters<EventSinkV2Shape["assertRuntimeStopStartAllowed"]>[0]) {
          yield* runtimeStops.assertStartAllowed(input);
          const reason = yield* usageRecovery.startBlocker(input.threadId, input.runId);
          if (reason !== null)
            return yield* Effect.fail(`Usage-limit successor start is held (${reason}).`);
        },
        Effect.mapError(stopError),
      ),
      reviewImportedHistory: (input) =>
        sql
          .withTransaction(
            ImportedChoice.reviewImportedHistory(input).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            ),
          )
          .pipe(
            Effect.map((facts) => facts.review),
            Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
          ),
      readImportedHistoryChoice: (input) =>
        sql
          .withTransaction(
            ImportedChoice.readImportedHistoryChoice(input).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            ),
          )
          .pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      assertImportedHistoryStartAllowed: (input) =>
        sql
          .withTransaction(
            ImportedChoice.claimImportedHistoryStart(input, tables).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            ),
          )
          .pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      readRuntimeStop: (commandId) =>
        runtimeStops.readState(commandId).pipe(Effect.mapError(stopError)),
      startRuntimeStop: (commandId, target, revalidate) =>
        runtimeStops.start(commandId, target, revalidate).pipe(Effect.mapError(stopError)),
      completeRuntimeStop: (commandId, result) =>
        runtimeStops.complete(commandId, result).pipe(Effect.mapError(stopError)),
      consumeProviderEvents: coordinator.consume,
      withProviderBatch,
      write: (input) =>
        writeEffect({ ...input, effects: [] }).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeWithEffects: (input) =>
        writeEffect(input).pipe(
          Effect.mapError((cause) =>
            isQueueAdvanceDeferred(cause)
              ? cause
              : new EventSinkWriteError({
                  eventCount: input.events.length,
                  ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                  cause,
                }),
          ),
        ),
      writeIfRunCurrent: (input) =>
        writeIfRunCurrentEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfProviderThreadOwner: (input) =>
        writeIfProviderThreadOwnerEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfProviderThreadUnchanged: (input) =>
        writeIfProviderThreadUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfTurnItemUnchanged: (input) =>
        writeIfTurnItemUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfSubagentUnchanged: (input) =>
        writeIfSubagentUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      commitLegacyPreflight,
      readLegacyPreflight: (commandId) =>
        legacyStorage.readLegacyPreflight(commandId).pipe(
          Effect.map(Option.fromUndefinedOr),
          Effect.mapError((cause) => new EventSinkWriteError({ commandId, eventCount: 0, cause })),
        ),
      readUnreleasedStartBirth: (run, attempt) =>
        readUnreleasedStartBirth(sql, run, attempt).pipe(
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      readAutoAccountBinding: (threadId, instanceId) =>
        autoAccountBindings
          .read(threadId, instanceId)
          .pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      readAutoAccountPreparationWorkspace: (threadId, runId) =>
        autoAccountBindings
          .readPreparationWorkspace(threadId, runId)
          .pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      readAutoLaunch: (commandId) =>
        autoAccountBindings
          .readLaunch(commandId)
          .pipe(
            Effect.mapError(
              (cause) => new EventSinkWriteError({ commandId, eventCount: 0, cause }),
            ),
          ),
      commitAutoLaunchRefusal: (input, message) =>
        commitAutoLaunchRefusal(input, message).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.request.commandId, eventCount: 0, cause }),
          ),
        ),
      readLifecycleByCommandId: ({ commandId }) =>
        Stream.fromEffect(legacyStorage.readLifecycleByCommandId(commandId)).pipe(
          Stream.flatMap(Stream.fromIterable),
          Stream.mapError((cause) => new EventSinkWriteError({ commandId, eventCount: 0, cause })),
        ),
      commitCommand: (input) =>
        commitCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: input.events.length,
                cause,
              }),
          ),
        ),
      commitRejectedCommand: (input) =>
        commitRejectedCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: 0,
                cause,
              }),
          ),
        ),
      commitProjectCommand: (input) =>
        commitProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 1, cause }),
          ),
        ),
      commitRejectedProjectCommand: (input) =>
        commitRejectedProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 0, cause }),
          ),
        ),
      stream: (input) =>
        stream(input).pipe(
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                ...(input?.afterSequence === undefined
                  ? {}
                  : { afterSequence: input.afterSequence }),
                cause,
              }),
          ),
        ),
      latestSequence: (input) =>
        eventStore.latestSequence(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                cause,
              }),
          ),
        ),
      canPromoteQueuedAtToolBoundary: Effect.fn("EventSink.canPromoteQueuedAtToolBoundary")(
        (input) =>
          Effect.gen(function* () {
            if (input.boundary.event.type !== "node.updated") return false;
            const node = input.boundary.event.payload;
            if (
              input.boundary.event.threadId !== input.threadId ||
              node.runId !== input.activeRunId ||
              node.kind !== "tool_call" ||
              node.status !== "completed" ||
              node.nativeItemRef?.strength !== "strong" ||
              node.nativeItemRef.nativeId == null
            )
              return false;
            const persisted = yield* sql`SELECT 1 FROM orchestration_events
              WHERE sequence = ${input.boundary.sequence} AND event_id = ${input.boundary.event.id}
                AND application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${input.threadId}
                AND event_type = 'node.updated' AND json_extract(payload_json, '$.id') = ${node.id}
                AND json_extract(payload_json, '$.runId') = ${input.activeRunId}
                AND json_extract(payload_json, '$.providerTurnId') = ${node.providerTurnId}
                AND json_extract(payload_json, '$.providerThreadId') = ${node.providerThreadId}
                AND json_extract(payload_json, '$.rootNodeId') = ${node.rootNodeId}
                AND json_extract(payload_json, '$.kind') = 'tool_call'
                AND json_extract(payload_json, '$.nativeItemRef.strength') = 'strong'
                AND json_extract(payload_json, '$.nativeItemRef.nativeId') = ${node.nativeItemRef.nativeId}
                AND json_extract(payload_json, '$.status') = 'completed'`;
            if (persisted.length !== 1) return false;
            const births = input.births ?? new Map();
            for (const runId of [input.activeRunId, input.queuedRunId]) {
              if (births.has(runId)) continue;
              const rows = yield* sql<{
                sequence: number;
                eligible: number;
                command_id: CommandId | null;
              }>`SELECT sequence, command_id,
              CASE WHEN json_type(payload_json, '$.queuedToolBoundaryEligible') = 'true' THEN 1 ELSE 0 END AS eligible FROM orchestration_events
            WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${input.threadId}
              AND event_type = 'run.created' AND json_extract(payload_json, '$.id') = ${runId}
            ORDER BY sequence DESC LIMIT 1`;
              if (rows[0] === undefined) {
                births.set(runId, null);
                continue;
              }
              const receipt =
                rows[0].command_id === null
                  ? Option.none()
                  : yield* commandReceipts.getByCommandId(rows[0].command_id);
              if (
                Option.isNone(receipt) ||
                receipt.value.status !== "accepted" ||
                receipt.value.threadId !== input.threadId ||
                receipt.value.resultSequence < rows[0].sequence
              ) {
                births.set(runId, null);
                continue;
              }
              const settings = yield* sql<{ runtime_mode: string; interaction_mode: string }>`SELECT
            json_extract(payload_json, '$.runtimeMode') AS runtime_mode, json_extract(payload_json, '$.interactionMode') AS interaction_mode
            FROM orchestration_events WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${input.threadId}
              AND event_type LIKE 'thread.%' AND sequence < ${rows[0].sequence} AND json_type(payload_json, '$.runtimeMode') = 'text'
            ORDER BY sequence DESC LIMIT 1`;
              births.set(
                runId,
                settings[0] === undefined
                  ? null
                  : {
                      sequence: rows[0].sequence,
                      queuedToolBoundaryEligible: rows[0].eligible === 1,
                      runtimeMode: settings[0].runtime_mode,
                      interactionMode: settings[0].interaction_mode,
                    },
              );
            }
            const queued = births.get(input.queuedRunId);
            const active = births.get(input.activeRunId);
            if (
              queued == null ||
              queued.queuedToolBoundaryEligible !== true ||
              active == null ||
              queued.sequence >= input.boundary.sequence ||
              queued.runtimeMode !== input.runtimeMode ||
              queued.interactionMode !== input.interactionMode ||
              active.runtimeMode !== input.runtimeMode ||
              active.interactionMode !== input.interactionMode
            )
              return false;
            const updates = yield* sql<{
              sequence: number;
            }>`SELECT sequence FROM orchestration_events
          WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${input.threadId}
            AND sequence > ${active.sequence} AND event_type IN ('message.created', 'message.updated') AND json_extract(payload_json, '$.id') = ${input.messageId}
          ORDER BY sequence DESC LIMIT 1`;
            if (updates[0] === undefined || updates[0].sequence >= input.boundary.sequence)
              return false;
            const completions = yield* sql<{
              sequence: number;
            }>`SELECT sequence FROM orchestration_events
          WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${input.threadId}
            AND sequence > ${active.sequence} AND event_type = 'node.updated' AND json_extract(payload_json, '$.id') = ${node.id}
            AND json_extract(payload_json, '$.providerTurnId') = ${node.providerTurnId}
            AND json_extract(payload_json, '$.status') = 'completed' ORDER BY sequence ASC LIMIT 1`;
            if (completions[0]?.sequence !== input.boundary.sequence) return false;
            const fences = yield* sql`SELECT 1 FROM orchestration_v2_projection_runs
          WHERE thread_id = ${input.threadId} AND run_id = ${input.queuedRunId}
            AND json_extract(payload_json, '$.queueHeld') = 1 LIMIT 1`;
            return fences.length === 0;
          }).pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      ),
      readByCommandId: (input) =>
        eventStore.readByCommandId(input).pipe(
          Stream.filter(isPublicStoredOrchestrationEvent),
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                cause,
              }),
          ),
        ),
    } satisfies EventSinkV2Shape);
    return eventSinkService;
  }),
);

/** Share the worker's outbox instance: enqueue wakeups are in-memory. */
export const layerFromStores = layerBase.pipe(Layer.provide(ThreadViewers.layer));

export const layer: Layer.Layer<
  EventSinkV2,
  never,
  EventStore.EventStoreV2 | ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient
> = layerFromStores.pipe(
  Layer.provide(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      EffectOutbox.layer,
      ProjectStore.layer,
      TurnItemPositionStore.layer,
    ),
  ),
);
