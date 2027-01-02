import * as RetirementAdmission from "../jones/providerRetirement/admissionWait.ts";
import {
  belongsToReleasedTask,
  makeProviderSessionClosures,
  identifyReleasedTask,
  identifyReleasedExecution,
  ownsMuseParent,
  releasedParentTurnIds,
  releasedTaskOutcome,
  verifyReleasedExecution,
  type ReleasedNativeTask,
  matchesProviderSessionCredentials,
  type CredentialBinding,
  type ProviderSessionClosureMatch,
} from "../jones/provider/providerSessionClosures.ts";
import * as StalledRetryEscalation from "../jones/provider/StalledRetryEscalation.ts";
import { lostQueryTasks } from "../jones/provider/LostQueryTasks.ts";
import * as DutyRelease from "../jones/workspaceRetirement/DutyRelease.ts";
import * as WorkspaceInterrupt from "../jones/orchestration/WorkspaceInterrupt.ts";
import * as ConversationPolicy from "../jones/conversationWorkspace/ConversationPolicy.ts";
import * as DecisionSnapshotAccess from "../jones/mcp/decisionSnapshot/access.ts";
import { PROVIDER_SCOPE_CLOSE_TIMEOUT_MS } from "../jones/cloud/shutdownBudget.ts";
import { WorkspaceLifecycle as WorkspaceLifecycleService } from "../jones/workspaceLifecycle/WorkspaceLifecycle.ts";
import { CurrentEffectClaim } from "../jones/workspaceLifecycle/ActiveEffectClaim.ts";
import { withOperation } from "../jones/workspaceLifecycle/NativeOperation.ts";
import * as WorkspaceLifecycle from "../jones/workspaceLifecycle/NativeBoundary.ts";
import { OpenDutyClaim } from "../jones/workspaceRetirement/DutyLifetimeLink.ts";
import * as WorkspaceDuty from "../jones/workspaceRetirement/Duty.ts";
import type * as RuntimeAttachment from "../jones/runtime/CurrentThreadRuntimeAttachment.ts";
import { makeSessionResidencyObserver } from "../jones/runtime/ProviderSessionResidency.ts";
import type * as RuntimeObservation from "../jones/provider/observations/ProviderThreadRuntimeObservation.ts";
import { selectTransferBindings } from "../jones/providerRetirement/transferBindings.ts";
import * as TransferPreflight from "../jones/providerRetirement/transferPreflight.ts";
import {
  CurrentTransferSource,
  transferSourceReplaced,
} from "../jones/providerRetirement/transferSource.ts";
import {
  launchPredecessors,
  makeProviderRecoveryPublication,
} from "../jones/providerRetirement/providerRecoveryPublication.ts";
import { makeProviderRecoveryRetirements } from "../jones/providerRetirement/providerRecoveryRetirement.ts";
import { makeWriterPresence } from "../jones/providerRetirement/writerAbsence.ts";
import * as RetirementLedger from "../jones/providerRetirement/RetirementLedger.ts";
import * as AccountTransfer from "../jones/providerRetirement/accountTransferRetirement.ts";
import * as PhysicalRuntimeEvidence from "../jones/runtime/PhysicalRuntimeEvidence.ts";
import * as NativeProvider from "../jones/nativeCreation/NativeCreationProviderGuard.ts";
import * as ProviderEventOrigin from "@t3tools/provider-core/server/jones/ProviderEventOrigin";
import * as EventStore from "./EventStore.ts";
import * as StartAdmission from "../jones/provider/StartAdmission.ts";
import * as RuntimeUseOpenGuard from "../jones/cleanup/RuntimeUseOpenGuard.ts";
import { RuntimeUseError } from "../jones/cleanup/RuntimeUseProtocol.ts";
import {
  runtimeBinding,
  unobservedRuntimeIdentity,
  ProviderRuntimeBindingError,
  type ProviderRuntimeLifecycle,
  type RuntimeRetirementReceipt,
  type ProviderAdapterSessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { makeRetainedNativeLoads } from "../jones/provider/RetainedNativeLoads.ts";
import * as WorkModeRetention from "../jones/workMode/Retention.ts";
import * as NodeUtil from "node:util";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type RunId,
  type ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import {
  PhysicalProcessObservation,
  ProviderRuntimeBinding as ProviderAdapterBinding,
  type ProviderRuntimeBinding,
} from "@t3tools/contracts/jones/providerRuntimeIdentity";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isOrchestrationV2WorkActive,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderSession,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  type OrchestrationV2AppThread,
  type OrchestrationV2PromptSuggestion,
  type OrchestrationV2RestartCancelledBackgroundWork as Work,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import type { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { normalizeModelMetricLabel } from "../observability/Attributes.ts";
import {
  providerSessionsTotal,
  providerTurnDuration,
  providerTurnsTotal,
  withMetrics,
} from "../observability/Metrics.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { isUnreachableFolder } from "../workspace/WorkspacePaths.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EMPTY_MCP_PROVIDER_SESSION_TOOLS,
  type McpProviderSessionConfig,
  type McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as CommandRelay from "../mcp/CommandRelay.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import { agentTools, resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "../mcp/mcpEnvironmentReferences.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import {
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  latestStartedRun,
  mergeRestartCancelledBackgroundWork,
  rosterTaskOfItem,
  withRosterTask,
} from "./RestartBackgroundNote.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { pullRequestWatchWillWake } from "./pullRequestWatch.ts";
import { threadHasWaitingGoal, watchAwaitsChecks } from "../jones/pullRequestWatch/goalWait.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";

const CurrentPublicationReconciliation = Context.Reference<
  | {
      readonly input: ProviderAdapter.RuntimeBindingPublicationInput;
      readonly revalidate: Effect.Effect<void, ProviderRuntimeBindingError>;
      readonly revalidateControl: (
        binding: ProviderRuntimeBinding,
      ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
    }
  | undefined
>("jones/provider/CurrentPublicationReconciliation", { defaultValue: () => undefined });

/** The turn-start transaction owns completion of its exact retained native fork. */
export class CurrentForkRecording extends Context.Reference<
  | {
      readonly runId: OrchestrationV2Run["id"];
      readonly attemptId: NonNullable<OrchestrationV2Run["activeAttemptId"]>;
      readonly transferId: string;
      readonly retain: (complete: Effect.Effect<void>) => void;
    }
  | undefined
>("jones/ProviderSessionManager/CurrentForkRecording", {
  defaultValue: () => undefined,
}) {}

const encodeForkRecordingKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const isRuntimeUseError = Schema.is(RuntimeUseError);

const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
// A runtime that cannot restore its session comes back as a summary of the thread, so it stays longer.
const NO_RESUME_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_IDLE_PIN_MS = 4 * 60 * 60 * 1000;
/** Past adapters' own 10 s stop fallbacks, so they settle first when the provider answers at all. */
export const PROVIDER_INTERRUPT_TIMEOUT_MS = 15 * 1000;

const busyTurnPrefix = (providerThreadId: ProviderThreadId) => `${providerThreadId}#`;
const busyTurnKey = (providerThreadId: ProviderThreadId, runOrdinal: number) =>
  `${busyTurnPrefix(providerThreadId)}${runOrdinal}`;
interface OwnBusyTurns {
  readonly providerThreadIds: ReadonlyArray<ProviderThreadId>;
  readonly throughRunOrdinal: number;
}
const isOwnBusyTurn = (turnKey: string, own: OwnBusyTurns) =>
  own.providerThreadIds.some((id) => {
    const prefix = busyTurnPrefix(id);
    return (
      turnKey.startsWith(prefix) && Number(turnKey.slice(prefix.length)) <= own.throughRunOrdinal
    );
  });
const UNLOAD_THREAD_TIMEOUT_MS = 10 * 1000;
// Providers can announce a retry and never resume. Longer than any adapter's own stall handling.
const PROVIDER_RETRY_STALL_TIMEOUT = Duration.minutes(15);
type ProviderErrorItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;
type ProviderRetryItem = ProviderErrorItem & {
  readonly providerTurnId: ProviderTurnId;
  readonly providerThreadId: ProviderThreadId;
  readonly retry: NonNullable<ProviderErrorItem["retry"]>;
};
/** Suggestions outlive their sessions, so keep only the most recently updated threads. */
const MAX_PROMPT_SUGGESTIONS = 256;
/** Per provider thread, counting ended tasks; tasks still listed are kept beyond it. */
const MAX_BACKGROUND_TASK_OWNERS = 256;
const EXTENSION_STATUS_PERSIST_INTERVAL_MS = 1_000;
const sameSessionExceptExtensionStatuses = (
  a: OrchestrationV2ProviderSession,
  b: OrchestrationV2ProviderSession,
) =>
  NodeUtil.isDeepStrictEqual(
    { ...a, extensionStatuses: undefined, updatedAt: b.updatedAt },
    { ...b, extensionStatuses: undefined },
  );
const WORKING_RUN_STATUSES: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "preparing",
  "starting",
  "running",
  "waiting",
];

const ACTIVE_SUBAGENT_STATUSES = OrchestrationV2Subagent.fields.status.literals.filter(
  isOrchestrationV2WorkActive,
);

/** Matches planDelegatedCompletionDelivery: true while a delegated task's result still wakes the thread. */
const delegatedTaskWillWake = (records: {
  readonly thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "delegatedCompletion">>;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "origin" | "status" | "runId" | "completionDelivery">
  >;
}): boolean =>
  records.thread.archivedAt === null &&
  records.thread.deletedAt === null &&
  records.subagents.some((task) => {
    const run = records.runs.find((candidate) => candidate.id === task.runId);
    const delivery = task.completionDelivery?.state;
    return (
      task.origin === "app_owned" &&
      isOrchestrationV2WorkActive(task.status) &&
      run !== undefined &&
      (run.delegatedCompletion?.disposition ?? "open") === "open" &&
      delivery !== "acknowledged" &&
      delivery !== "delivered" &&
      delivery !== "disposed"
    );
  });

/** An older watch still wakes the thread, but the current goal is not waiting for it. */
const watchRequestedSince = (watch: ThreadPullRequestWatch, since: number) =>
  Date.parse(watch.requestedAt ?? watch.startedAt) >= since;

export const ProviderSessionReleaseReason = Schema.Literals([
  "idle_timeout",
  "runtime_error",
  "manual_shutdown",
  "server_shutdown",
]);
export type ProviderSessionReleaseReason = typeof ProviderSessionReleaseReason.Type;

// Tool calls that only a live provider process can end.
const releasedToolCallTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "command_execution",
  "dynamic_tool",
];
const lostWorkItemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  ...releasedToolCallTypes,
  "subagent",
];
const lostTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "interrupted",
  "failed",
  "cancelled",
];
const activeTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "pending",
  "running",
  "waiting",
];

export class ProviderSessionOpenError extends Schema.TaggedError<ProviderSessionOpenError>()(
  "ProviderSessionOpenError",
  {
    instanceId: ProviderInstanceId,
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open provider instance ${this.instanceId} session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionLookupError extends Schema.TaggedError<ProviderSessionLookupError>()(
  "ProviderSessionLookupError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to look up provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionCloseError extends Schema.TaggedError<ProviderSessionCloseError>()(
  "ProviderSessionCloseError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionReleaseError extends Schema.TaggedError<ProviderSessionReleaseError>()(
  "ProviderSessionReleaseError",
  {
    providerSessionId: ProviderSessionId,
    reason: ProviderSessionReleaseReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to release provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionActivityError extends Schema.TaggedError<ProviderSessionActivityError>()(
  "ProviderSessionActivityError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to update provider session activity for ${this.providerSessionId}.`;
  }
}

export const ProviderSessionManagerV2Error = Schema.Union([
  ProviderSessionOpenError,
  ProviderWorkspaceMissingError,
  ProviderSessionLookupError,
  ProviderSessionCloseError,
  ProviderSessionReleaseError,
  RetirementLedger.WriterRetirementError,
  RetirementAdmission.WriterRetirementPendingError,
  ProviderSessionActivityError,
]);
export type ProviderSessionManagerV2Error = typeof ProviderSessionManagerV2Error.Type;

export interface ProviderSessionManagerV2Shape {
  readonly readCurrentThreadRuntimeAttachment?: (
    threadId: ThreadId,
  ) => Effect.Effect<RuntimeAttachment.CurrentThreadRuntimeAttachment>;
  readonly observeThreadActivity?: (
    threadId: ThreadId,
  ) => Effect.Effect<RuntimeObservation.ProviderRuntimeObservation>;
  readonly hasRetiredWriter?: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
  }) => Effect.Effect<boolean>;
  readonly awaitThreadRetirement?: (input: {
    readonly threadId: ThreadId;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<
    void,
    RetirementLedger.WriterRetirementError | RetirementAdmission.WriterRetirementPendingError
  >;
  readonly reconcileThreadBindingPublication?: (input: {
    readonly run: OrchestrationV2Run;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly revalidateControl?: (
      binding: ProviderRuntimeBinding,
    ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
  }) => Effect.Effect<OrchestrationV2ProviderThread | null, ProviderSessionManagerV2Error>;
  readonly captureThreadRetirement?: (
    binding: ProviderRuntimeBinding,
  ) => Effect.Effect<
    ProviderAdapter.CapturedRuntimeRetirement | null,
    ProviderSessionManagerV2Error
  >;
  /** Jones: true while the live session's shared process cannot take a new conversation. */
  readonly refusesNewConversations?: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<boolean>;
  /** Jones: true only when this process provably holds no writer for the recorded binding. */
  readonly proveThreadWriterAbsent?: (input: {
    /**
     * The replacement shares no native conversation with the writer, so a shared process that
     * already detached this thread may stay up for its other threads.
     */
    readonly startsNewConversation?: true;
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly runtimeGeneration: string | undefined;
  }) => Effect.Effect<boolean>;
  /** Jones: false while a live session holds this thread and could never prove it let go. */
  readonly canProveThreadTransfer?: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
  }) => Effect.Effect<boolean>;
  readonly shutdown: Effect.Effect<void>;
  readonly open: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
    readonly expectedDriver?: ProviderDriverKind;
    readonly initialTurnAllowsPromptSuggestions?: boolean;
    readonly resumeFromSession?: OrchestrationV2ProviderSession;
    readonly revalidateStartAdmission?: Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
    readonly nativeCreationGuard?: ProviderAdapter.ProviderAdapterTurnInput["nativeCreationGuard"];
    readonly initialNativeThreadId?: string;
    readonly requireExistingSession?: boolean;
    readonly initialProviderItemIdentityVersion?: 2;
  }) => Effect.Effect<
    ProviderAdapter.ProviderAdapterSessionRuntime,
    ProviderSessionManagerV2Error,
    // Until it closes, another thread's open keeps this process, even after an outside update.
    Scope.Scope
  >;
  /** Refuses, before any workspace change, a session `open` would refuse for its driver. */
  readonly checkCompatible: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly instanceId: ProviderInstanceId;
    readonly expectedDriver: ProviderDriverKind;
  }) => Effect.Effect<void, ProviderSessionOpenError>;
  readonly get: (
    providerSessionId: ProviderSessionId,
    options?: { readonly touchActivity?: boolean; readonly controlScope?: Scope.Scope },
  ) => Effect.Effect<
    Option.Option<ProviderAdapter.ProviderAdapterSessionRuntime>,
    ProviderSessionManagerV2Error
  >;
  readonly captureCurrentThreadRuntimeStop?: (
    threadId: ThreadId,
  ) => Effect.Effect<
    ProviderAdapter.CapturedRuntimeStop | null,
    ProviderAdapter.ProviderAdapterError
  >;
  readonly isMcpCallerAttached: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerInstanceId: ProviderInstanceId;
    readonly mcpCredentialId: string;
  }) => Effect.Effect<boolean>;
  readonly settleHandoff?: <E, R>(
    input: HandoffSettlementInput<E, R>,
  ) => Effect.Effect<void, E | ProviderSessionLookupError, R>;
  readonly isLive: (providerSessionId: ProviderSessionId) => Effect.Effect<boolean>;
  readonly close: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly closeInstance: (
    instanceId: ProviderInstanceId,
    options?: {
      /** Joins every original close, matched by the owner captured before native startup. */
      readonly awaitRetirement?: boolean;
      /** Sign-out retires only sessions whose captured credentials match. */
      readonly credentialBinding?: CredentialBinding;
    },
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly release: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
    readonly credentialOwner?: ProviderSessionClosureMatch;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly detach: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly detail?: string;
    readonly revokeMcpCredential?: boolean;
    readonly providerThreadId?: ProviderThreadId;
    readonly replacementProviderSessionId?: ProviderSessionId;
    readonly retireOnAccountTransfer?: boolean;
    readonly requireWriterRetirement?: boolean;
    readonly handoffProviderThread?: OrchestrationV2ProviderThread;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /**
   * Holds the session busy for the run's turn while `effect` runs, so a start still waiting on
   * its native fork or checkpoint baseline is not released as idle.
   */
  readonly holdForTurnStart: <A, E, R>(
    input: {
      readonly providerSessionId: ProviderSessionId;
      readonly providerThreadId: ProviderThreadId;
      readonly runOrdinal: number;
    },
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /**
   * Releases the session unless, at the moment of removal, a turn is busy on it other than one
   * of `ownProviderThreadIds` from a run up to `throughRunOrdinal`. Checked atomically with turn
   * starts. Succeeds with whether it was released.
   */
  readonly releaseUnlessBusy: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly ownProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly throughRunOrdinal: number;
    /** Keeps the session when it succeeds with true, checked atomically with the removal. */
    readonly keepIf?: Effect.Effect<boolean>;
    /** Also ends a process the provider would keep for its next session. */
    readonly retireProcess?: boolean;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<boolean, ProviderSessionManagerV2Error>;
  /**
   * Other threads with a run or background work on this session's shared process; empty when
   * it serves one thread.
   */
  readonly otherWorkingThreads: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<ReadonlyArray<ThreadId>>;
  /**
   * Forgets that the thread has this provider thread loaded, so its next resume reaches the
   * adapter. Leaves the attachment, idle unload and MCP credential alone, unlike detach.
   */
  readonly forgetLoadedProviderThread: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  }) => Effect.Effect<void>;
  /** The thread's latest predicted next prompt, then each replacement. */
  readonly subscribePromptSuggestion: (
    threadId: ThreadId,
  ) => Stream.Stream<OrchestrationV2PromptSuggestion>;
}

export class ProviderSessionManagerV2 extends Context.Service<
  ProviderSessionManagerV2,
  ProviderSessionManagerV2Shape
>()("t3/orchestration-v2/ProviderSessionManager/ProviderSessionManagerV2") {}

interface CompletedThreadTransfer {
  readonly source: ProviderAdapterSessionRuntime;
  readonly bindings: ReadonlyArray<ProviderRuntimeBinding>;
  readonly providerThreadId: ProviderThreadId | undefined;
  readonly replacementProviderSessionId: ProviderSessionId | undefined;
}

type TransferRetirementUpdate = readonly [
  capture:
    | { readonly pending: RetirementLedger.Retirement }
    | {
        readonly record: RetirementLedger.Retirement;
        readonly idleUnloadFibers: ReadonlyArray<Fiber.Fiber<void, never>>;
        readonly idleFiber: LiveSessionEntry["idleFiber"];
      }
    | "ordinary"
    | undefined,
  sessions: Map<string, LiveSessionEntry>,
];

interface HandoffSettlementInput<E, R> {
  readonly runtime: ProviderAdapterSessionRuntime;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly settle: Effect.Effect<unknown, E, R>;
}

interface ProviderSessionEventSubscriber {
  readonly queue: Queue.Queue<ProviderSessionEventSignal, Cause.Done>;
  readonly settled: Deferred.Deferred<void>;
  /** Upstream: rejects unrelated events before they wake this subscriber's run. */
  readonly accept: ((event: ProviderAdapter.ProviderAdapterEvent) => boolean) | undefined;
}

interface LiveSessionEntry {
  readonly credentialOwner: ProviderSessionClosureMatch;
  readonly eventPumpSettled: Deferred.Deferred<void>;
  readonly failureOwnership: { readonly permit: Semaphore.Semaphore; failed: boolean };
  readonly completedThreadTransfers: ReadonlyMap<ThreadId, CompletedThreadTransfer>;
  readonly openedCwd: string | null;
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
  readonly lastDetachedThreadId?: ThreadId;
  readonly loadedProviderThreadKeyByThread: ReadonlyMap<ThreadId, string>;
  /** null marks an unknown catalog; undefined means MCP refresh is not configured. */
  readonly openedWithLinkedEnvironments: boolean | null | undefined;
  readonly linkedEnvironmentsByThread: ReadonlyMap<ThreadId, boolean | null>;
  /** Scope revocation to recorded credential ids so superseded sessions cannot revoke replacements opened before detach. */
  readonly mcpCredentialIdByThread: ReadonlyMap<ThreadId, string>;
  readonly supportsMultipleProviderThreads: boolean;
  readonly viewedIdlePolicy: ProviderAdapter.ViewedIdlePolicy | undefined;
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly exposedRuntime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly eventSubscribers: Ref.Ref<ReadonlyMap<number, ProviderSessionEventSubscriber>>;
  readonly preparingCompactions: Ref.Ref<number>;
  /** Native ids of prepared copies not yet applied or discarded. */
  readonly readyCompactions: Ref.Ref<ReadonlySet<string>>;
  readonly requestEventPermit: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  /** Increases with every open, so a late release can tell a replacement took its session id. */
  readonly openGeneration: number;
  readonly requestIdleRelease: Deferred.Deferred<void> | undefined;
  readonly superseded: Deferred.Deferred<void> | undefined;
  readonly busyTurns: ReadonlySet<string>;
  readonly idleFiber: Fiber.Fiber<unknown, unknown> | null;
  readonly pinnedSinceMs: number | null;
  /** Keyed by native thread: a fresh session leaves the replaced one to unload on its own timer. */
  readonly idleThreadUnloads: ReadonlyMap<ProviderThreadId, IdleThreadUnload>;
  /** The machine's address each thread's connection was opened from, to notice that it is dead. */
  readonly internetAddressByThread: Map<ThreadId, string | undefined>;
  readonly backgroundTaskRuns: ReturnType<typeof makeBackgroundTaskRuns>;
  /** Scopes of the starts and rollbacks using this session, which do not count as busy turns. */
  readonly openScopes: Set<Scope.Scope>;
}

interface IdleThreadUnload {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly generation: number;
  readonly fiber: Fiber.Fiber<void, never> | null;
}

type ProviderSessionEventSignal =
  | { readonly type: "event"; readonly event: ProviderAdapter.ProviderAdapterEvent }
  | {
      readonly type: "failure";
      readonly cause: Cause.Cause<ProviderAdapter.ProviderAdapterError>;
    };

export interface ProviderSessionManagerV2LayerOptions {
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly configureMcp?: boolean;
}

function releaseStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2ProviderSession["status"] {
  return reason === "runtime_error" ? "error" : "stopped";
}

function releasedRuntimeRequestStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2RuntimeRequest["status"] {
  return reason === "manual_shutdown" || reason === "server_shutdown" ? "cancelled" : "expired";
}

function sessionKey(providerSessionId: ProviderSessionId): string {
  return String(providerSessionId);
}

function sessionScopedArtifactThreadId(
  event: ProviderAdapter.ProviderAdapterEvent,
): ThreadId | undefined {
  switch (event.type) {
    case "runtime_identity.observed":
      return event.binding.threadId;
    case "provider_thread.updated":
      return event.sessionScoped === true
        ? (event.providerThread.appThreadId ?? undefined)
        : undefined;
    case "runtime_request.updated":
      return event.runtimeRequest.providerTurnId === null ? event.threadId : undefined;
    case "node.updated":
      return event.node.runId === null && event.node.runtimeRequestId !== null
        ? event.node.threadId
        : undefined;
    case "subagent.updated":
      return event.sessionScoped === true ? event.subagent.threadId : undefined;
    case "turn_item.updated":
      if (event.sessionScoped === true) return event.turnItem.threadId;
      return event.turnItem.runId === null &&
        (event.turnItem.type === "approval_request" || event.turnItem.type === "user_input_request")
        ? event.turnItem.threadId
        : undefined;
    default:
      return undefined;
  }
}

/**
 * The run each background task first appeared under. Adapters report lost work without its run,
 * often after clearing the stored roster that had it.
 */
function makeBackgroundTaskRuns() {
  const ordinalsByThread = new Map<ProviderThreadId, Map<string, number>>();
  return {
    remember: (providerThread: OrchestrationV2ProviderThread) => {
      const tasks = providerThread.pendingBackgroundTasks ?? [];
      if (tasks.length === 0) return;
      const ordinals = ordinalsByThread.get(providerThread.id) ?? new Map<string, number>();
      ordinalsByThread.set(providerThread.id, ordinals);
      for (const { taskId } of tasks) {
        const ordinal = ordinals.get(taskId) ?? providerThread.lastRunOrdinal;
        if (ordinal === null) continue;
        // Reinserting keeps listed tasks newest, so the cap drops only ended ones.
        ordinals.delete(taskId);
        ordinals.set(taskId, ordinal);
      }
      const limit = Math.max(MAX_BACKGROUND_TASK_OWNERS, tasks.length);
      for (const taskId of ordinals.keys()) {
        if (ordinals.size <= limit) break;
        ordinals.delete(taskId);
      }
    },
    ordinalOf: (providerThreadId: ProviderThreadId, taskId: string) =>
      ordinalsByThread.get(providerThreadId)?.get(taskId),
  };
}

function providerThreadRuntimeKey(
  providerThread: Parameters<
    ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]
  >[0]["providerThread"],
): string {
  const nativeThreadRef = providerThread.nativeThreadRef;
  return JSON.stringify([
    providerThread.id,
    providerThread.providerSessionId,
    providerThread.providerInstanceId,
    providerThread.runtimeIdentity?.runtimeGeneration ?? null,
    nativeThreadRef?.driver ?? null,
    nativeThreadRef?.nativeId ?? null,
  ]);
}

function isLoadKeyFor(
  loadKey: string | undefined,
  providerThread: Parameters<typeof providerThreadRuntimeKey>[0],
): boolean {
  return (
    loadKey === undefined ||
    (JSON.parse(loadKey) as { providerThread: string }).providerThread ===
      providerThreadRuntimeKey(providerThread)
  );
}

function providerThreadLoadKey(input: {
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly providerThread: Parameters<
    ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]
  >[0]["providerThread"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
}): string {
  const modelSelection =
    input.modelSelection === undefined
      ? undefined
      : (input.runtime.normalizeThreadLoadModelSelection?.(input.modelSelection) ??
        input.modelSelection);
  return JSON.stringify({
    providerThread: providerThreadRuntimeKey(input.providerThread),
    modelSelection: modelSelection ?? null,
    runtimePolicy: input.runtimePolicy ?? null,
    // Redacted values serialize as a placeholder, so a changed token needs its own digest.
    environment: ProviderAdapter.runtimePolicyEnvironmentKey(input.runtimePolicy),
  });
}

const isWriterRetirementFailure = Schema.is(
  Schema.Union([
    RetirementAdmission.WriterRetirementPendingError,
    RetirementLedger.WriterRetirementError,
  ]),
);
export const layerWithOptions = (
  options: ProviderSessionManagerV2LayerOptions = {},
): Layer.Layer<
  ProviderSessionManagerV2,
  never,
  | CommandOutputHub.CommandOutputHub
  | EventSink.EventSinkV2
  | EventStore.EventStoreV2
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | McpSessionRegistry.McpSessionRegistry
  | ProjectionStore.ProjectionStoreV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProviderInstallationGate.ProviderInstallationGate
  | ThreadCommandExecutor.ThreadCommandExecutor
  | AgentPullRequestEnds.AgentPullRequestEnds
  | ThreadViewers.ThreadViewers
> =>
  Layer.effect(
    ProviderSessionManagerV2,
    Effect.gen(function* () {
      const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const prepareTextCache = yield* DocumentText.makeAttachmentTextPreparer();
      const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const agentPullRequestEnds = yield* AgentPullRequestEnds.AgentPullRequestEnds;
      /** Unreadable settings must preserve explicit browser-access opt-outs. */
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
      const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
      const withEnvironmentReferences = Effect.fn(
        "ProviderSessionManagerV2.withEnvironmentReferences",
      )(function* (threadId: ThreadId, tools: McpProviderSessionTools) {
        const names = environmentReferenceNames(tools.servers);
        if (names.length === 0) return tools;
        const environment = yield* HostProcess.Environment;
        // Read each time, so a token rotated in the shell profile reaches the next session.
        const unset = names.filter((name) => environment[name] === undefined);
        const shell: Partial<Record<string, string>> =
          unset.length === 0 || Option.isNone(spawner)
            ? {}
            : yield* readLoginShellVariables(unset).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
              );
        const expanded = expandEnvironmentReferences(
          tools.servers,
          (name) => environment[name] ?? shell[name],
        );
        if (expanded.missing.length > 0) {
          yield* Effect.logWarning("Left out MCP servers whose environment variables aren't set.", {
            threadId,
            missing: expanded.missing,
          });
        }
        return agentTools(expanded.servers, tools.disabledSkills, tools.disabledAgentMcpServers);
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const physicalEvidence = yield* PhysicalRuntimeEvidence.make;
      const runtimeUseGuard = yield* RuntimeUseOpenGuard.make;
      const commandOutput = yield* CommandOutputHub.CommandOutputHub;
      const promptSuggestionStore = yield* SubscriptionRef.make<
        ReadonlyMap<ThreadId, NonNullable<OrchestrationV2PromptSuggestion>>
      >(new Map());
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const conversationPolicy = yield* Effect.serviceOption(ConversationPolicy.ConversationPolicy);
      const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const threadViewers = yield* ThreadViewers.ThreadViewers;
      const agentScope = yield* AgentScope;
      const internetAddress = yield* HostProcess.InternetAddress;
      const networkInterfaces = yield* HostProcess.NetworkInterfaces;
      const portDiscovery = yield* Effect.serviceOption(PortScanner.PortDiscovery);
      const hasListeningAgentServerFor = (
        threadIds: ReadonlySet<ThreadId>,
        sessionId: ProviderSessionId,
        loadId?: string,
      ) =>
        Option.isNone(portDiscovery) || threadIds.size === 0
          ? Effect.succeed(false)
          : portDiscovery.value
              .hasAgentServerForThreads(threadIds, { sessionId, loadId })
              .pipe(Effect.catchCause(() => Effect.succeed(false)));
      const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
      yield* WorkspaceDuty.startup;
      const workspaceDuty = yield* WorkspaceDuty.hooks;
      const dutyRelease = yield* DutyRelease.make;
      type OriginalThreadLoad = {
        target:
          | (Pick<
              OrchestrationV2ProviderThread,
              "id" | "appThreadId" | "providerSessionId" | "providerInstanceId" | "driver"
            > & {
              readonly nativeThreadId: string | null;
            })
          | undefined;
        readonly loadKey: string;
        readonly awaitsForkRecording: boolean;
        readonly settings: {
          readonly modelSelection?: ModelSelection;
          readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
        };
        completeRetainedLoad?: () => void;
        // A captured undefined means MCP refresh is unconfigured, not an unfinished read.
        linkedEnvironments: { readonly value: boolean | null | undefined } | undefined;
        binding: ProviderRuntimeBinding | undefined;
        publication:
          | {
              readonly handle: ProviderAdapter.CapturedRuntimeBindingPublication;
              readonly input: ProviderAdapter.RuntimeBindingPublicationInput;
              readonly ordinaryStart:
                | { readonly runId: OrchestrationV2Run["id"]; readonly effectId: string }
                | undefined;
              readonly readCompleted: Effect.Effect<
                OrchestrationV2ProviderThread | null,
                ProviderAdapter.ProviderAdapterError
              >;
            }
          | undefined;
      };
      const lifecycleOwners = new WeakMap<
        Scope.Closeable,
        { active: boolean; readonly runtime: ProviderAdapterSessionRuntime | undefined }
      >();
      // Jones: what each runtime of this process ever bound, for proving a lost writer absent.
      const writerPresence = makeWriterPresence();
      const transferRefusals = TransferPreflight.makeTransferRefusals();
      const originalThreadLoads = new WeakMap<
        ProviderAdapterSessionRuntime,
        Map<ThreadId, OriginalThreadLoad>
      >();
      const makeRuntimeLifecycle = (
        providerSessionId: ProviderSessionId,
        instanceId: ProviderInstanceId,
        driver: ProviderAdapterSessionRuntime["driver"],
        sessionScope: Scope.Closeable,
        owner: { runtime: ProviderAdapterSessionRuntime | undefined; active: boolean },
        dutyHandle: Effect.Success<ReturnType<typeof workspaceDuty.hold>>,
      ): ProviderRuntimeLifecycle => {
        const reservations = new Map<
          string,
          {
            readonly previous: Map<string, string | null>;
            readonly capturedThreadIds: Set<ThreadId>;
            readonly bindings: Map<string, ThreadId>;
            readonly invalidated: Set<string>;
          }
        >();
        const publicationAuthorities = new WeakMap<
          ProviderAdapter.RuntimeBindingPublicationInput,
          {
            readonly revalidate: Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
            readonly nativeGuard: NativeProvider.NativeProviderExecutionGuard | undefined;
          }
        >();
        const protocolError = (cause: unknown) =>
          new ProviderRuntimeBindingError({
            driver,
            detail:
              "Failed to establish the actual provider runtime binding; native effects must not be replayed.",
            cause,
          });
        const revalidateCurrent = Effect.fn("ProviderSessionManager.revalidateCurrent")(function* (
          threadId: ThreadId,
        ) {
          if (!owner.active) return yield* protocolError("The original runtime scope has closed.");
          if (owner.runtime !== undefined) {
            const live = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (live?.runtime !== owner.runtime || !live.attachedThreadIds.has(threadId))
              return yield* protocolError("The original native-load attachment changed.");
          }
          const admitted = yield* StartAdmission.CurrentRevalidation;
          if (admitted === undefined)
            return yield* protocolError("Original load admission is unavailable.");
          yield* admitted;
        });
        const readThread = (threadId: ThreadId, id: string) =>
          projectionStore
            .getThreadRecords(threadId, ["providerThreads"], {
              providerThreadIds: [ProviderThreadId.make(id)],
            })
            .pipe(
              Effect.map((records) => records.providerThreads.find((thread) => thread.id === id)),
            );
        const publication = makeProviderRecoveryPublication({
          driver,
          instanceId,
          providerSessionId,
          reservations,
          allocate: (threadId) =>
            idAllocator.allocate
              .event({ threadId, providerSessionId })
              .pipe(Effect.mapError(protocolError)),
          readThread: (threadId, id) =>
            readThread(threadId, id).pipe(Effect.mapError(protocolError)),
          events: eventStore,
          sink: eventSink,
          ingestor: providerEventIngestor,
          physical: {
            bind: (binding, lease) =>
              physicalEvidence
                .bind(binding, lease)
                .pipe(
                  Effect.tap(() =>
                    workspaceDuty
                      .bindSession(dutyHandle, binding.providerThreadId, binding.runtimeGeneration)
                      .pipe(
                        Effect.catch((cause) =>
                          Effect.logDebug("Native session duty binding unavailable", { cause }),
                        ),
                      ),
                  ),
                ),
          },
          forgetTransfers: forgetCompletedThreadTransfers,
          revalidateGuard: Effect.fn("ProviderSessionManager.revalidatePublicationGuard")(
            (
              threadId: ThreadId,
              publication: Parameters<
                Parameters<typeof makeProviderRecoveryPublication>[0]["revalidateGuard"]
              >[1],
            ) =>
              Effect.gen(function* () {
                if (!owner.active)
                  return yield* protocolError("The original publication runtime scope has closed.");
                if (owner.runtime !== undefined) {
                  const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
                  if (entry?.runtime !== owner.runtime || !entry.attachedThreadIds.has(threadId))
                    return yield* protocolError(
                      "The original publication runtime attachment changed.",
                    );
                }
                const original = publicationAuthorities.get(publication.input);
                if (original === undefined)
                  return yield* protocolError("Original publication authority was lost.");
                const reconciliation = yield* CurrentPublicationReconciliation;
                if (
                  reconciliation?.input === publication.input &&
                  original.nativeGuard === undefined
                ) {
                  yield* reconciliation.revalidate;
                  yield* reconciliation.revalidateControl(publication.binding);
                } else yield* original.revalidate;
                yield* NativeProvider.revalidateNativeProviderGuard(original.nativeGuard, {
                  threadId,
                });
              }).pipe(
                Effect.provideService(StartAdmission.CurrentBindingPublication, publication),
                Effect.mapError(protocolError),
              ),
          ),
          bindGuard: Effect.fn("ProviderSessionManager.bindPublicationGuard")(
            (
              binding: ProviderRuntimeBinding,
              value: ProviderAdapter.RuntimeBindingPublicationInput,
            ) =>
              Effect.gen(function* () {
                const original = publicationAuthorities.get(value);
                if (original === undefined)
                  return yield* protocolError("Original native publication guard was lost.");
                if (original.nativeGuard !== undefined)
                  yield* NativeProvider.bindNativeProviderGuard(original.nativeGuard, binding);
              }).pipe(Effect.mapError(protocolError)),
          ),
        });
        const captureOriginalLoadBinding = Effect.fn(
          "ProviderSessionManager.captureOriginalLoadBinding",
        )(function* (value: Parameters<ProviderRuntimeLifecycle["bind"]>[0]) {
          const runtime = owner.runtime;
          const threadId = value.providerThread.appThreadId;
          if (
            runtime === undefined ||
            (yield* Ref.get(sessions)).get(sessionKey(providerSessionId))?.runtime !== runtime ||
            threadId === null
          )
            return;
          const original = originalThreadLoads.get(runtime)?.get(threadId);
          if (original === undefined) return;
          const target = original.target;
          if (
            target !== undefined &&
            (target.id !== value.providerThread.id ||
              target.appThreadId !== threadId ||
              target.providerSessionId !== providerSessionId ||
              target.providerInstanceId !== instanceId ||
              target.driver !== driver ||
              (target.nativeThreadId !== null &&
                target.nativeThreadId !== value.providerThread.nativeThreadRef?.nativeId))
          )
            return yield* protocolError("The native result changed the original load target.");
          original.target ??= {
            id: value.providerThread.id,
            appThreadId: threadId,
            providerSessionId,
            providerInstanceId: instanceId,
            driver,
            nativeThreadId: value.providerThread.nativeThreadRef?.nativeId ?? null,
          };
          if (original.binding === undefined)
            original.binding = runtimeBinding(value.providerThread, value.runtimeGeneration);
          return { runtime, threadId, original };
        });
        const prepareBindingPublication = Effect.fn(
          "ProviderSessionManager.prepareBindingPublication",
        )((value: Parameters<ProviderRuntimeLifecycle["bind"]>[0]) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const admitted = yield* StartAdmission.CurrentRevalidation;
              const guard = yield* Effect.serviceOption(NativeProvider.CurrentNativeGuard);
              const actualBinding = runtimeBinding(value.providerThread, value.runtimeGeneration);
              if (admitted === undefined || actualBinding === undefined)
                return yield* protocolError(
                  "Original native load authority or binding is unavailable.",
                );
              if (!publicationAuthorities.has(value))
                publicationAuthorities.set(value, {
                  revalidate: admitted,
                  nativeGuard: Option.getOrUndefined(guard),
                });
              const captured = yield* restore(captureOriginalLoadBinding(value));
              const handle = yield* restore(publication.prepare(value));
              if (captured !== undefined) {
                const claim = yield* Effect.serviceOption(CurrentEffectClaim);
                const ordinaryStart =
                  driver === "codex" &&
                  captured.original.publication === undefined &&
                  Option.isSome(claim) &&
                  Option.isNone(guard) &&
                  !captured.original.awaitsForkRecording
                    ? yield* claim.value
                        .use((effect) =>
                          Effect.succeed(
                            effect.request.type === "provider-turn.start" &&
                              effect.nativeCreationExecutionReference === undefined &&
                              effect.threadId === captured.threadId
                              ? { runId: effect.request.runId, effectId: effect.id }
                              : undefined,
                          ),
                        )
                        .pipe(Effect.mapError(protocolError))
                    : undefined;
                const current = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
                if (
                  current?.runtime !== captured.runtime ||
                  originalThreadLoads.get(captured.runtime)?.get(captured.threadId) !==
                    captured.original ||
                  (captured.original.publication !== undefined &&
                    captured.original.publication.handle !== handle)
                )
                  return yield* protocolError(
                    "The original load changed before publication preparation completed.",
                  );
                captured.original.publication ??= {
                  handle,
                  input: value,
                  ordinaryStart,
                  readCompleted: publication.readCompleted(handle),
                };
              }
              return handle;
            }),
          ),
        );
        const forgetGeneration = Effect.fn("ProviderSessionManager.forgetGeneration")(function* (
          generation: string,
        ) {
          const reservation = reservations.get(generation);
          reservations.delete(generation);
          const runtime = owner.runtime;
          const loads = runtime === undefined ? undefined : originalThreadLoads.get(runtime);
          if (loads !== undefined)
            for (const [threadId, original] of loads)
              if (original.binding?.runtimeGeneration === generation) loads.delete(threadId);
          yield* physicalEvidence.abandon(generation);
          return reservation;
        });
        const clearRetiredGeneration = Effect.fn("ProviderSessionManager.clearRetiredGeneration")(
          function* (generation: string, bindings: ReadonlyMap<string, ThreadId> | undefined) {
            if (bindings === undefined) return;
            for (const [id, threadId] of bindings) {
              const current = yield* readThread(threadId, id);
              if (current?.runtimeIdentity?.runtimeGeneration !== generation) continue;
              const [cleared] = yield* eventSink.write({
                runtimeIdentityBoundary: {
                  expectedGeneration: generation,
                  expectedActiveProviderThreadId: current.id,
                },
                events: [
                  {
                    id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                    type: "provider-thread.updated",
                    threadId,
                    occurredAt: yield* DateTime.now,
                    payload: {
                      ...current,
                      runtimeIdentity: {
                        requested: current.runtimeIdentity.requested,
                        observed: unobservedRuntimeIdentity(),
                      },
                    },
                  },
                ],
              });
              scopeClosures.recordGenerationClear(sessionScope, generation, cleared?.event);
            }
          },
        );
        return {
          reserve: Effect.fn("ProviderSessionManager.reserve")((threadId) =>
            Effect.gen(function* () {
              yield* revalidateCurrent(threadId);
              const rows = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
              const generation = String(
                yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              );
              writerPresence.issue(generation);
              reservations.set(generation, {
                previous: launchPredecessors(rows.providerThreads, {
                  threadId,
                  instanceId,
                  driver,
                }),
                capturedThreadIds: new Set([threadId]),
                bindings: new Map(),
                invalidated: new Set(),
              });
              return generation;
            }).pipe(Effect.mapError(protocolError)),
          ),
          admit: Effect.fn("ProviderSessionManager.admit")(({ runtimeGeneration, threadId }) =>
            Effect.gen(function* () {
              yield* revalidateCurrent(threadId);
              const reservation = reservations.get(runtimeGeneration);
              if (reservation === undefined)
                return yield* protocolError("The launch reservation was lost.");
              yield* assertRetirementClear({
                threadId,
                providerSessionId,
                instanceId,
                source: (yield* Ref.get(sessions)).get(sessionKey(providerSessionId))?.runtime,
              });
              // Jones: launch admission resumes the workspace's native transition.
              yield* beforeSessionUse(
                threadId,
                providerSessionId,
                Effect.gen(function* () {
                  if (reservations.get(runtimeGeneration) !== reservation)
                    return yield* protocolError("The launch reservation changed.");
                  yield* revalidateCurrent(threadId);
                }),
              );
              const rows = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
              if (reservations.get(runtimeGeneration) !== reservation)
                return yield* protocolError("The launch reservation was lost.");
              // A shared producer first sees a sibling's predecessor when admitting that thread.
              const capturePredecessor = !reservation.capturedThreadIds.has(threadId);
              const predecessors = launchPredecessors(rows.providerThreads, {
                threadId,
                instanceId,
                driver,
              });
              for (const [id, predecessor] of predecessors) {
                if (reservation.bindings.has(id)) continue;
                if (capturePredecessor) {
                  reservation.previous.set(id, predecessor);
                } else if (predecessor !== (reservation.previous.get(id) ?? null)) {
                  return yield* protocolError(
                    "The original launch predecessor changed before admission.",
                  );
                }
              }
              reservation.capturedThreadIds.add(threadId);
            }).pipe(Effect.mapError(protocolError)),
          ),
          prepareBindingPublication,
          bind: (value) =>
            prepareBindingPublication(value).pipe(
              Effect.flatMap((handle) => handle.complete),
              Effect.tap(StartAdmission.captureClaudeBinding),
            ),
          abandon: Effect.fn("ProviderSessionManager.abandon")(function* (generation) {
            const retired = yield* forgetGeneration(generation);
            yield* clearRetiredGeneration(generation, retired?.bindings);
          }, Effect.mapError(protocolError)),
          retireForReplacement: Effect.fn("ProviderSessionManager.retireForReplacement")(function* (
            binding,
          ) {
            const generation = binding.runtimeGeneration;
            const reservation = reservations.get(generation);
            if (
              !owner.active ||
              reservation?.bindings.get(binding.providerThreadId) !== binding.threadId
            )
              return yield* protocolError("The retired predecessor is not owned by this runtime.");
            const current = yield* readThread(binding.threadId, binding.providerThreadId);
            const currentBinding =
              current === undefined ? undefined : runtimeBinding(current, generation);
            if (
              current?.runtimeIdentity?.runtimeGeneration !== generation ||
              currentBinding === undefined ||
              !Schema.toEquivalence(ProviderAdapterBinding)(currentBinding, binding) ||
              reservations.get(generation) !== reservation
            )
              return yield* protocolError("The retired predecessor changed before replacement.");
            yield* forgetGeneration(generation);
            return clearRetiredGeneration(generation, reservation.bindings).pipe(
              Effect.mapError(protocolError),
            );
          }, Effect.mapError(protocolError)),
          invalidate: Effect.fn("ProviderSessionManager.invalidate")((binding) =>
            Effect.gen(function* () {
              const runtime = owner.runtime;
              const loads = runtime === undefined ? undefined : originalThreadLoads.get(runtime);
              const original = loads?.get(binding.threadId);
              if (
                original?.binding !== undefined &&
                Schema.toEquivalence(ProviderAdapterBinding)(original.binding, binding)
              )
                loads?.delete(binding.threadId);
              yield* physicalEvidence.invalidate(binding);
              const current = yield* readThread(binding.threadId, binding.providerThreadId);
              if (
                current?.runtimeIdentity?.runtimeGeneration !== binding.runtimeGeneration ||
                current.nativeThreadRef?.nativeId !== binding.nativeThreadId
              )
                return;
              reservations
                .get(binding.runtimeGeneration)
                ?.invalidated.add(binding.providerThreadId);
              const [cleared] = yield* eventSink.write({
                runtimeEvidence: binding,
                runtimeIdentityBoundary: {
                  expectedGeneration: binding.runtimeGeneration,
                  expectedActiveProviderThreadId: binding.providerThreadId,
                },
                events: [
                  {
                    id: yield* idAllocator.allocate.event({
                      threadId: binding.threadId,
                      providerSessionId,
                    }),
                    type: "provider-thread.updated",
                    threadId: binding.threadId,
                    occurredAt: yield* DateTime.now,
                    payload: {
                      ...current,
                      runtimeIdentity: {
                        requested: current.runtimeIdentity.requested,
                        observed: unobservedRuntimeIdentity(),
                      },
                    },
                  },
                ],
              });
              scopeClosures.recordGenerationClear(
                sessionScope,
                binding.runtimeGeneration,
                cleared?.event,
              );
            }).pipe(Effect.mapError(protocolError)),
          ),
        };
      };

      // Labs flag, read live: Codex per turn (its shared session outlives a toggle), Claude per query.
      // Unreadable settings keep it off.
      const promptSuggestionsEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.promptSuggestionsEnabled),
            Effect.orElseSucceed(() => false),
          );
      // Labs flag, read live: Codex picks it up when a thread loads, the others at once.
      const backgroundCompactionEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.backgroundCompactionEnabled),
            Effect.orElseSucceed(() => false),
          );
      // Read per turn, so the feedback instruction follows the setting without a restart.
      const agentFeedbackMode = Option.isNone(serverSettings)
        ? Effect.succeed("off" as const)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.agentFeedback.mode),
            Effect.orElseSucceed(() => "off" as const),
          );
      const mcpProjectFor = (settings: ServerSettingsValue, thread: OrchestrationV2AppThread) => ({
        id: thread.projectId,
        servers: new Set(
          Object.entries(
            settings.projectSettingsOverrides[thread.projectId]?.mcpServers ?? {},
          ).flatMap(([name, config]) => (config.transport ? [name] : [])),
        ),
        toolOverrides: thread.toolOverrides,
      });
      const agentAccessSettings = Effect.fn("ProviderSessionManagerV2.agentAccessSettings")(
        function* (threadId: ThreadId) {
          if (Option.isNone(serverSettings))
            return {
              mcpProject: undefined,
              browser: true,
              device: false,
              decisionSnapshot: false,
              tools: EMPTY_MCP_PROVIDER_SESSION_TOOLS,
            };
          let settingsRead: ServerSettingsValue | undefined;
          return yield* Effect.gen(function* () {
            const settings = yield* serverSettings.value.getSettings;
            settingsRead = settings;
            const thread = yield* projectionStore.getThread(threadId);
            const mcp = {
              mcpProject: mcpProjectFor(settings, thread),
              tools: resolveAgentTools(settings, thread.projectId, thread.toolOverrides),
            };
            const entries = Object.values(settings.projectSettingsOverrides);
            const browserOverridden = entries.some(
              (entry) => entry.enableAgentBrowserAccess !== undefined,
            );
            const deviceOverridden = entries.some(
              (entry) => entry.enableAgentDeviceAccess !== undefined,
            );
            // Jones: the decision-snapshot grant follows the same project override rule.
            const decisionSnapshotOverridden =
              DecisionSnapshotAccess.hasAgentDecisionSnapshotProjectOverride(settings);
            if (browserOverridden || deviceOverridden || decisionSnapshotOverridden) {
              const project = Option.isSome(projectService)
                ? yield* projectService.value.getById(thread.projectId)
                : Option.none();
              if (Option.isNone(project))
                return {
                  // Tool settings are keyed by id, so they apply without the project.
                  ...mcp,
                  browser: browserOverridden ? false : settings.enableAgentBrowserAccess,
                  device:
                    settings.enableDeviceSupport &&
                    !deviceOverridden &&
                    settings.enableAgentDeviceAccess,
                  decisionSnapshot: DecisionSnapshotAccess.resolveAgentDecisionSnapshotAccess(
                    settings,
                    thread.projectId,
                    false,
                  ),
                };
            }
            const effective = resolveProjectSettings(settings, thread.projectId).settings;
            return {
              ...mcp,
              browser: effective.enableAgentBrowserAccess,
              device: settings.enableDeviceSupport && effective.enableAgentDeviceAccess,
              decisionSnapshot: DecisionSnapshotAccess.resolveAgentDecisionSnapshotAccess(
                settings,
                thread.projectId,
                true,
              ),
            };
          }).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                yield* Effect.logWarning(
                  "Could not resolve agent access; withholding optional agent tools and user MCP servers.",
                  { threadId, cause },
                );
                // Servers can be withheld, but skills and the agent's own servers belong to the
                // provider: every one still known to be off stays off.
                const lastTools = (yield* mcpSessions.read(threadId))?.tools;
                const lastKnown = lastTools?.disabledSkills ?? [];
                // The agent's own servers turned off don't depend on the project or thread.
                const serversOff =
                  settingsRead === undefined
                    ? lastTools?.disabledAgentMcpServers
                    : resolveAgentTools(settingsRead, null).disabledAgentMcpServers;
                const threadOff = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) =>
                    Object.entries(thread.toolOverrides?.skills ?? {}).flatMap(([name, on]) =>
                      on ? [] : [name],
                    ),
                  ),
                  Effect.orElseSucceed(() => []),
                );
                return {
                  browser: false,
                  device: false,
                  decisionSnapshot: false,
                  mcpProject: undefined,
                  tools: agentTools([], [...lastKnown, ...threadOff], serversOff),
                };
              }),
            ),
          );
        },
      );
      // oxlint-disable-next-line eslint/require-yield -- legacy Jones generator keeps the Effect.gen shape
      const readLinkedEnvironments = Effect.gen(function* () {
        if (options.configureMcp === false || Option.isNone(serverSettings)) return undefined;
        // Linked environments are always on unless a managed policy turns them off.
        return (
          managedCapabilityDenial(serverSettings.value.managedPolicy, "linkedEnvironments") ===
          undefined
        );
      });
      const layerScope = yield* Effect.scope;
      // Group signals stop providers before restart capture; drop post-signal events so recovery owns that state.
      const shutdownSignal = { received: false };
      const onShutdownSignal = () => {
        shutdownSignal.received = true;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGINT", onShutdownSignal);
          process.on("SIGTERM", onShutdownSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGINT", onShutdownSignal);
            process.off("SIGTERM", onShutdownSignal);
          }),
      );
      const sessions = yield* Ref.make(new Map<string, LiveSessionEntry>());
      const observeResidency = makeSessionResidencyObserver(Ref.get(sessions));
      const retirements = RetirementLedger.makeRetirementLedger();
      const recoveryRetirements = makeProviderRecoveryRetirements();
      const equivalentBinding = Schema.toEquivalence(ProviderAdapterBinding);
      const forgetCompletedThreadTransfers = (threadId: ThreadId) =>
        Ref.update(sessions, (current) => {
          const next = new Map(current);
          for (const [key, entry] of current) {
            if (!entry.completedThreadTransfers.has(threadId)) continue;
            const completedThreadTransfers = new Map(entry.completedThreadTransfers);
            completedThreadTransfers.delete(threadId);
            next.set(key, { ...entry, completedThreadTransfers });
          }
          return next;
        });
      const readMetadata = Effect.fn("ProviderSessionManager.readMetadata")(function* (
        instanceId: ProviderInstanceId,
      ) {
        if (registry.getMetadata === undefined) return undefined;
        return yield* registry.getMetadata(instanceId).pipe(Effect.orElseSucceed(() => undefined));
      });
      const readDestinationKey = (instanceId: ProviderInstanceId) =>
        readMetadata(instanceId).pipe(Effect.map(AccountTransfer.retirementConversationKey));
      const assertRetirementClear = (input: {
        readonly threadId: ThreadId;
        readonly providerSessionId: ProviderSessionId;
        readonly instanceId: ProviderInstanceId;
        readonly source?: object | undefined;
      }) =>
        Effect.all([readDestinationKey(input.instanceId), Ref.get(sessions)]).pipe(
          Effect.flatMap(([destinationKey, entries]) =>
            retirements.blocks({ ...input, destinationKey }) ||
            // Jones: a source that refused to hand the thread over still holds its writer.
            transferRefusals.blocks(entries.values(), input)
              ? Effect.fail(
                  new ProviderSessionOpenError({
                    instanceId: input.instanceId,
                    providerSessionId: input.providerSessionId,
                    cause: "The original native writer has not finished retiring.",
                  }),
                )
              : Effect.void,
          ),
        );

      // Retry per released entry; reusing ids must not lose cleanup for earlier threads.
      const releaseRecordRetries = yield* FiberSet.make();
      const releaseCleanups = yield* FiberSet.make();
      const nextSubscriberId = yield* Ref.make(0);
      const sessionOpen = yield* KeyedLock.make<ProviderSessionId>();
      const sessionStatus = yield* KeyedLock.make<ProviderSessionId>();
      const openGenerations = yield* Ref.make(0);
      /** Kept until the latest open records its release, so an older release still sees it was replaced. */
      const latestOpenGeneration = new Map<string, number>();
      const threadAttachment = yield* KeyedLock.make<string>();
      const threadAttachmentKey = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) => `${input.providerSessionId}\u0000${input.threadId}`;
      const isViewed = (entry: LiveSessionEntry, providerThreadId?: ProviderThreadId) => {
        if (providerThreadId === undefined) {
          return [...entry.loadedProviderThreadKeyByThread.keys()].some(threadViewers.isViewed);
        }
        const pending = entry.idleThreadUnloads.get(providerThreadId);
        if (pending === undefined || !threadViewers.isViewed(pending.threadId)) return false;
        // A fresh start can leave several native threads attached to the same app thread.
        const loaded = entry.loadedProviderThreadKeyByThread.get(pending.threadId);
        return loaded !== undefined && isLoadKeyFor(loaded, pending.providerThread);
      };
      const checkWhenIdle = Effect.fnUntraced(function* (
        runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
        check: Effect.Effect<void | "retry">,
        providerThreadId?: ProviderThreadId,
        requestIdleRelease?: Deferred.Deferred<void>,
      ) {
        const override = options.idleTimeoutMs ?? runtime.idleTimeoutMs;
        const canResume =
          runtime.canResumeAfterRestart ??
          runtime.providerSession.capabilities.turns.supportsNativeResume === true;
        const timeout = Math.max(
          1,
          override ?? (canResume ? DEFAULT_IDLE_TIMEOUT_MS : NO_RESUME_IDLE_TIMEOUT_MS),
        );
        const startedAt =
          override === undefined && canResume ? yield* Clock.currentTimeMillis : undefined;
        const wait = Effect.gen(function* () {
          yield* Effect.sleep(Duration.millis(timeout));
          while (true) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(runtime.providerSessionId));
            if (entry?.runtime !== runtime) return false;
            const policy = entry.viewedIdlePolicy;
            if (startedAt === undefined || !policy || !isViewed(entry, providerThreadId)) break;
            // A requested update closes this process anyway, so a viewer no longer keeps it warm.
            if (requestIdleRelease && (yield* Deferred.isDone(requestIdleRelease))) break;
            const remaining = startedAt + policy.timeoutMs - (yield* Clock.currentTimeMillis);
            if (remaining <= 0) break;
            const invalidated = yield* policy.invalidated.pipe(
              Effect.timeoutOption(Math.min(timeout, remaining)),
            );
            if (Option.isSome(invalidated)) break;
          }
          return true;
        });
        let update = requestIdleRelease;
        do {
          const ready =
            update === undefined
              ? yield* wait
              : yield* Effect.raceFirst(
                  wait,
                  Deferred.await(update).pipe(Effect.as("update" as const)),
                );
          if (!ready) return;
          // Keep listening across timer retries, but consume the update only once while pinned.
          if (ready === "update") update = undefined;
        } while ((yield* check) === "retry");
      });
      const readDelegatedTaskWait = Effect.fn("ProviderSessionManager.readDelegatedTaskWait")(
        function* (threadId: ThreadId) {
          const { thread, subagents } = yield* projectionStore.getThreadRecords(
            threadId,
            ["subagents"],
            { subagentStatuses: ACTIVE_SUBAGENT_STATUSES },
          );
          const runIds = subagents.flatMap((task) =>
            task.origin === "app_owned" && task.runId !== null ? [task.runId] : [],
          );
          if (runIds.length === 0) return { thread, waiting: false };
          const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], { runIds });
          return { thread, waiting: delegatedTaskWillWake({ thread, runs, subagents }) };
        },
      );
      const maxIdlePinMs = Math.max(0, options.maxIdlePinMs ?? DEFAULT_MAX_IDLE_PIN_MS);
      interface PreparedMcpCredential {
        readonly mcpCredentialId: string | undefined;
        readonly issued: boolean;
      }
      /** ACP and OpenCode consume credentials during openSession; reserve them against revocation until publication. */
      const mcpCredentialReservations = new Map<string, number>();
      const mcpReservationKey = (threadId: ThreadId, mcpCredentialId: string) =>
        `${threadId}\0${mcpCredentialId}`;
      const reserveMcpCredential = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        mcpCredentialReservations.set(key, (mcpCredentialReservations.get(key) ?? 0) + 1);
      };
      const dropMcpCredentialReservation = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        const count = mcpCredentialReservations.get(key) ?? 0;
        if (count <= 1) {
          mcpCredentialReservations.delete(key);
        } else {
          mcpCredentialReservations.set(key, count - 1);
        }
      };
      const isMcpCredentialReserved = (threadId: ThreadId, mcpCredentialId: string) =>
        (mcpCredentialReservations.get(mcpReservationKey(threadId, mcpCredentialId)) ?? 0) > 0;
      const mcpGateway = yield* Effect.serviceOption(McpGateway.McpGateway);
      const commandRelay = yield* Effect.serviceOption(CommandRelay.CommandRelay);
      const mcpGatewayEnabled =
        Option.isSome(serverSettings) &&
        managedCapabilityDenial(serverSettings.value.managedPolicy, "mcpGateway") === undefined;
      const routeThroughGateway = Effect.fn("ProviderSessionManagerV2.routeThroughGateway")(
        function* (credential: McpProviderSessionConfig, tools: McpProviderSessionTools) {
          if (Option.isNone(mcpGateway)) return tools;
          return yield* mcpGateway.value.route({
            enabled: mcpGatewayEnabled,
            providerInstanceId: credential.providerInstanceId,
            threadId: credential.threadId,
            credentialId: credential.providerSessionId,
            endpoint: credential.endpoint,
            authorizationHeader: credential.authorizationHeader,
            tools,
          });
        },
      );
      const mcpPrepareLock = yield* KeyedLock.make<ThreadId>();
      const gatewayHooks = (threadId: ThreadId, fingerprint: string | undefined) => {
        if (Option.isNone(mcpGateway)) return {};
        const refreshGatewayTools = Effect.fn("ProviderSessionManagerV2.refreshGatewayTools")(
          function* (
            thread: OrchestrationV2AppThread,
          ): Effect.fn.Return<McpProviderSessionConfig | undefined> {
            const session = yield* mcpSessions.read(threadId);
            if (!session || Option.isNone(serverSettings)) return session;
            const settings = yield* serverSettings.value.getSettings.pipe(
              Effect.orElseSucceed(() => undefined),
            );
            if (!mcpGatewayEnabled || settings === undefined) return session;
            const configured = resolveAgentTools(settings, thread.projectId, thread.toolOverrides);
            // Compare before shell expansion and OAuth routing so unchanged turns do neither.
            if (configured.fingerprint === fingerprint) return session;
            const tools = yield* withEnvironmentReferences(threadId, configured);
            const updated = {
              ...session,
              mcpProject: mcpProjectFor(settings, thread),
              ...gatewayHooks(threadId, configured.fingerprint),
              tools: yield* routeThroughGateway(session, tools),
            };
            yield* mcpSessions.set(updated);
            return updated;
          },
          (effect) => mcpPrepareLock.withLock(threadId, effect),
        );
        return {
          gatewaySignInRequired: (server: string) =>
            mcpGateway.value.signInRequired(threadId, server),
          refreshGatewayTools,
          ...(mcpGatewayEnabled && Option.isSome(commandRelay)
            ? { relayCommands: commandRelay.value.relay }
            : {}),
        };
      };
      /** Serialize prepares per thread so concurrent rotations cannot revoke each other's credentials. */
      const prepareMcpSession = (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
      ): Effect.Effect<PreparedMcpCredential> =>
        options.configureMcp === false
          ? mcpSessions
              .clear(threadId)
              .pipe(Effect.as<PreparedMcpCredential>({ mcpCredentialId: undefined, issued: false }))
          : mcpPrepareLock.withLock(
              threadId,
              Effect.gen(function* () {
                // Live providers build MCP clients once; reuse credentials across workspace handoffs.
                const {
                  browser: browserToolsAvailable,
                  device: deviceToolsAvailable,
                  decisionSnapshot: decisionSnapshotAvailable,
                  mcpProject,
                  tools: configured,
                } = yield* agentAccessSettings(threadId);
                const routedFingerprint = mcpGatewayEnabled ? configured.fingerprint : undefined;
                const tools = yield* withEnvironmentReferences(threadId, configured);
                const capabilities = new Set<
                  import("../mcp/McpInvocationContext.ts").McpCapability
                >(["orchestration", "worktree", "pull-requests", "issues"]);
                if (browserToolsAvailable) capabilities.add("preview");
                if (deviceToolsAvailable) capabilities.add("device");
                const backgroundWait = yield* registry.get(providerInstanceId).pipe(
                  Effect.flatMap((adapter) => adapter.getCapabilities()),
                  Effect.map((adapter) => adapter.tools.supportsBackgroundWait === true),
                  Effect.option,
                );
                if (Option.getOrElse(backgroundWait, () => false)) {
                  capabilities.add("background-wait");
                }
                const subagent = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) => thread.lineage.relationshipToParent === "subagent"),
                  Effect.orElseSucceed(() => false),
                );
                if (decisionSnapshotAvailable)
                  capabilities.add(DecisionSnapshotAccess.DECISION_SNAPSHOT_CAPABILITY);
                const existing = yield* mcpSessions.read(threadId);
                if (existing !== undefined) {
                  // Reserve before async validation so release cannot revoke between validation and reservation.
                  reserveMcpCredential(threadId, existing.providerSessionId);
                  const rawToken = existing.authorizationHeader.replace(/^Bearer\s+/, "");
                  // Interrupted resolution must release the reservation before the caller learns of it.
                  const resolved = yield* mcpSessionRegistry
                    .resolve(rawToken)
                    .pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() =>
                          dropMcpCredentialReservation(threadId, existing.providerSessionId),
                        ),
                      ),
                    );
                  if (
                    resolved !== undefined &&
                    resolved.thread.threadId === threadId &&
                    resolved.thread.providerInstanceId === providerInstanceId &&
                    // Jones: any optional capability change rotates the credential.
                    DecisionSnapshotAccess.mcpGrantMatches(resolved.capabilities, capabilities) &&
                    // A credential issued while the lineage read failed is replaced once it works.
                    (resolved.thread.subagent === true) === subagent
                  ) {
                    // The credential stays; the user's tools are re-read on
                    // every prepare so a reopened process picks up an edit. Routing reads the
                    // secret store, so an interruption before the caller gets the credential
                    // releases the reservation, as during resolution.
                    yield* Effect.gen(function* () {
                      yield* mcpSessions.set({
                        ...existing,
                        mcpProject,
                        ...gatewayHooks(threadId, routedFingerprint),
                        tools: yield* routeThroughGateway(existing, tools),
                      });
                    }).pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() =>
                          dropMcpCredentialReservation(threadId, existing.providerSessionId),
                        ),
                      ),
                    );
                    return { mcpCredentialId: existing.providerSessionId, issued: false };
                  }
                  dropMcpCredentialReservation(threadId, existing.providerSessionId);
                }
                // The old bearer's gateway routes end with it, before routing the new one can be
                // interrupted, so its open relays don't outlive the revocation.
                yield* mcpSessionRegistry
                  .revokeThread(threadId)
                  .pipe(
                    Effect.andThen(
                      Option.isSome(mcpGateway)
                        ? mcpGateway.value.forgetThread(threadId)
                        : Effect.void,
                    ),
                    Effect.uninterruptible,
                  );
                const credential = yield* mcpSessionRegistry.issue({
                  threadId,
                  providerInstanceId,
                  browserToolsAvailable,
                  capabilities,
                  subagent,
                });
                yield* mcpSessions.set({
                  ...credential.config,
                  subagent,
                  mcpProject,
                  ...gatewayHooks(threadId, routedFingerprint),
                  tools: yield* routeThroughGateway(credential.config, tools),
                  hasPendingWake: Effect.gen(function* () {
                    // Before the watches: a command gone from here has already ended its watch.
                    const agentEnds = [
                      ...(agentPullRequestEnds.byThread.get(threadId)?.values() ?? []),
                    ];
                    const { thread, waiting } = yield* readDelegatedTaskWait(threadId);
                    if (waiting) return true;
                    if (
                      thread.archivedAt !== null ||
                      thread.deletedAt !== null ||
                      thread.settledAt !== null ||
                      thread.settledOverride === "settled"
                    )
                      return false;
                    const candidateLinks = threadPullRequestsOf(thread).filter(
                      (link) =>
                        link.watch !== undefined &&
                        link.source !== "stack-dismissed" &&
                        (link.snapshot === null || link.snapshot.state === "open") &&
                        !agentEnds.some((end) =>
                          AgentPullRequestEnds.endsPullRequest(end, link.number),
                        ),
                    );
                    if (candidateLinks.length === 0) return false;
                    const { runs, providerThreads } = yield* projectionStore.getThreadRecords(
                      threadId,
                      ["runs", "providerThreads"],
                      {
                        latestStartedRunOnly: true,
                        providerThreadIds:
                          thread.activeProviderThreadId === null
                            ? []
                            : [thread.activeProviderThreadId],
                      },
                    );
                    const hasWaitingGoal = threadHasWaitingGoal({ thread, providerThreads });
                    const watches = candidateLinks.flatMap((link) =>
                      link.watch !== undefined &&
                      (pullRequestWatchWillWake(link) ||
                        (hasWaitingGoal && watchAwaitsChecks(link.watch)))
                        ? [link.watch]
                        : [],
                    );
                    if (watches.length === 0) return false;
                    // A goal can span several runs, so its own start decides when the provider reports it.
                    // Take the earlier of goal start and run start so provider clock skew cannot hide a
                    // watch started by the current run.
                    const goalStartedAt = providerThreads[0]?.goal?.startedAt;
                    const parsedGoalStartedAt =
                      goalStartedAt !== undefined ? Date.parse(goalStartedAt) : Number.NaN;
                    const runStartedAt = runs[0]?.startedAt;
                    const runStartedAtMs =
                      runStartedAt == null ? undefined : DateTime.toEpochMillis(runStartedAt);
                    const since =
                      !Number.isNaN(parsedGoalStartedAt) && runStartedAtMs !== undefined
                        ? Math.min(parsedGoalStartedAt, runStartedAtMs)
                        : !Number.isNaN(parsedGoalStartedAt)
                          ? parsedGoalStartedAt
                          : runStartedAtMs;
                    return (
                      since !== undefined &&
                      watches.some((watch) => watchRequestedSince(watch, since))
                    );
                  }).pipe(Effect.orElseSucceed(() => false)),
                });
                reserveMcpCredential(threadId, credential.config.providerSessionId);
                return { mcpCredentialId: credential.config.providerSessionId, issued: true };
              }),
            );
      const clearMcpSession = (threadId: ThreadId, mcpCredentialId?: string) =>
        mcpCredentialId === undefined
          ? mcpSessionRegistry.revokeThread(threadId).pipe(
              Effect.tap(() => mcpSessions.clear(threadId)),
              Effect.tap(() =>
                Option.isSome(mcpGateway) ? mcpGateway.value.forgetThread(threadId) : Effect.void,
              ),
            )
          : mcpSessionRegistry.revokeProviderSession(mcpCredentialId).pipe(
              Effect.tap(() =>
                Option.isSome(mcpGateway)
                  ? mcpGateway.value.revokeCredential(mcpCredentialId)
                  : Effect.void,
              ),
              Effect.tap(() =>
                Effect.gen(function* () {
                  if ((yield* mcpSessions.read(threadId))?.providerSessionId === mcpCredentialId) {
                    yield* mcpSessions.clear(threadId);
                  }
                }),
              ),
            );

      const drainingRuntimes = new WeakSet<ProviderAdapterSessionRuntime>();
      const subscriberReleaseCleanup = new WeakMap<
        Queue.Queue<ProviderSessionEventSignal, Cause.Done>,
        Effect.Effect<void>
      >();

      // Queued events can persist tool calls after the release-time scan, so sweep once the last subscriber drains.
      const shareAfterDrain = (afterDrain: Effect.Effect<void>, subscriberCount: number) => {
        let remaining = subscriberCount;
        return Effect.suspend(() => (--remaining === 0 ? afterDrain : Effect.void));
      };

      // The pump sees every text chunk. Reject unrelated snapshots before waking other runs.
      const publishToSubscribers = Effect.fnUntraced(function* (
        subscribers: LiveSessionEntry["eventSubscribers"],
        event: ProviderAdapter.ProviderAdapterEvent,
      ) {
        const signal = { type: "event", event } as const;
        for (const { queue, accept } of (yield* Ref.get(subscribers)).values()) {
          if (accept === undefined || accept(event)) yield* Queue.offer(queue, signal);
        }
      });

      const failSubscribers = Effect.fn("ProviderSessionManager.failSubscribers")(function* (
        entry: LiveSessionEntry,
        detail: string,
        afterDrain: Effect.Effect<void>,
        cause?: Cause.Cause<ProviderAdapter.ProviderAdapterError>,
        detachedThreadId?: ThreadId,
        drain = false,
      ) {
        const error = new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: entry.runtime.driver,
          providerSessionId: entry.runtime.providerSessionId,
          raisedByT3: true,
          ...(detachedThreadId === undefined ? {} : { detachedThreadId }),
          cause: detail,
        });
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        const cleanup = shareAfterDrain(afterDrain, subscribers.size);
        yield* Effect.forEach(
          subscribers.values(),
          ({ queue }) => {
            if (!drain) subscriberReleaseCleanup.set(queue, cleanup);
            return Queue.offer(queue, {
              type: "failure",
              cause: cause ?? Cause.fail(error),
            });
          },
          { discard: true },
        );
        if (drain) {
          yield* Effect.forEach(subscribers.values(), ({ settled }) => Deferred.await(settled), {
            concurrency: "unbounded",
            discard: true,
          });
          yield* afterDrain;
        }
      });

      // Server shutdown interrupts subscribers rather than ending them: a
      // cleanly ended stream without a terminal fails its run, while an
      // interrupted one leaves run settlement to restart recovery.
      const interruptSubscribers = Effect.fn("ProviderSessionManager.interruptSubscribers")(
        function* (entry: LiveSessionEntry) {
          const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
          yield* Effect.forEach(
            subscribers.values(),
            ({ queue }) => Queue.clear(queue).pipe(Effect.andThen(Queue.interrupt(queue))),
            { discard: true },
          );
        },
      );

      // Server shutdown intentionally clears them; a provider-announced Stop
      // must let consumers drain them before the stream completes.
      const endSubscribers = Effect.fn("ProviderSessionManager.endSubscribers")(function* (
        entry: LiveSessionEntry,
        afterDrain: Effect.Effect<void>,
      ) {
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        yield* Effect.forEach(subscribers.values(), ({ queue }) => Queue.end(queue), {
          discard: true,
        });
        yield* Effect.forEach(subscribers.values(), ({ settled }) => Deferred.await(settled), {
          concurrency: "unbounded",
          discard: true,
        });
        yield* afterDrain;
      });

      const cancelIdleFiber = (fiber: LiveSessionEntry["idleFiber"]) =>
        fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

      const writeProviderSessionEvents = Effect.fn(
        "ProviderSessionManager.writeProviderSessionEvents",
      )(function* (input: {
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
        readonly threadIds: Iterable<ThreadId>;
        readonly type: "provider-session.attached" | "provider-session.updated";
        readonly payload: OrchestrationV2ProviderSession;
        readonly onlyIf?: Effect.Effect<boolean>;
        readonly append?: ReadonlyArray<OrchestrationV2DomainEvent>;
        readonly replaceProviderSessionSequences?: ReadonlyArray<number>;
      }) {
        const now = yield* DateTime.now;
        const sessionEvents = yield* Effect.forEach(input.threadIds, (threadId) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event({
                threadId,
                providerSessionId: input.runtime.providerSessionId,
              }),
              type: input.type,
              threadId,
              driver: input.runtime.driver,
              providerInstanceId: input.runtime.instanceId,
              occurredAt: now,
              payload: input.payload,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        const events = [...sessionEvents, ...(input.append ?? [])];
        if (events.length === 0) return [];
        return yield* eventSink.write({
          events,
          ...(input.onlyIf === undefined ? {} : { onlyIf: input.onlyIf }),
          ...(input.replaceProviderSessionSequences?.length
            ? { replaceProviderSessionSequences: input.replaceProviderSessionSequences }
            : {}),
        });
      });

      const makeDetachEvent = Effect.fn("ProviderSessionManager.makeDetachEvent")(
        function* (input: {
          readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
          readonly threadId: ThreadId;
          readonly reason?: string;
        }) {
          const now = yield* DateTime.now;
          return {
            id: yield* idAllocator.allocate.event({
              threadId: input.threadId,
              providerSessionId: input.runtime.providerSessionId,
            }),
            type: "provider-session.detached",
            threadId: input.threadId,
            driver: input.runtime.driver,
            providerInstanceId: input.runtime.instanceId,
            occurredAt: now,
            payload: {
              providerSessionId: input.runtime.providerSessionId,
              detachedAt: now,
              ...(input.reason === undefined ? {} : { reason: input.reason }),
            },
          } satisfies OrchestrationV2DomainEvent;
        },
      );

      const writeIdleDetachEvent = Effect.fn("ProviderSessionManager.writeIdleDetachEvent")(
        function* (input: {
          readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
          readonly threadId: ThreadId;
        }) {
          yield* eventSink.write({
            events: [
              yield* makeDetachEvent({
                ...input,
                reason: "Idle thread unloaded from the shared provider session.",
              }),
            ],
          });
        },
      );

      const writeReleasedSessionEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSessionEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
      }) {
        const now = yield* DateTime.now;
        const {
          startupPhase: _startupPhase,
          startupPhaseThreadId: _startupPhaseThreadId,
          ...providerSession
        } = input.entry.runtime.providerSession;
        const payload: OrchestrationV2ProviderSession = {
          ...providerSession,
          status: releaseStatusFor(input.reason),
          ...(providerSession.extensionStatuses === undefined ? {} : { extensionStatuses: [] }),
          updatedAt: now,
          lastError:
            input.reason === "runtime_error" ? (input.detail ?? "Provider runtime failed.") : null,
        };
        // Scope close runs outside the open lock. Serialize the terminal status
        // write with publication of a replacement generation of this session.
        const sessionId = input.entry.runtime.providerSessionId;
        const key = sessionKey(sessionId);
        const { attachedThreadIds, lastDetachedThreadId } = input.entry;
        // With every thread detached, the status still needs a thread to persist through;
        // detaching it again in the same write keeps live clients from re-adding the session.
        const viaDetached = attachedThreadIds.size === 0 && lastDetachedThreadId !== undefined;
        yield* sessionStatus.withLock(
          sessionId,
          Effect.gen(function* () {
            if (latestOpenGeneration.get(key) !== input.entry.openGeneration) return;
            yield* writeProviderSessionEvents({
              runtime: input.entry.runtime,
              threadIds: viaDetached ? [lastDetachedThreadId] : attachedThreadIds,
              type: "provider-session.updated",
              payload,
              ...(viaDetached
                ? {
                    append: [
                      yield* makeDetachEvent({
                        runtime: input.entry.runtime,
                        threadId: lastDetachedThreadId,
                      }),
                    ],
                  }
                : {}),
            });
            latestOpenGeneration.delete(key);
          }),
        );
      });

      // A detach removes its thread before releasing, but that thread's records still need releasing.
      const releasedThreadIds = (input: {
        readonly entry: LiveSessionEntry;
        readonly detachedThreadId?: ThreadId;
      }) => {
        const threadIds = new Set(input.entry.attachedThreadIds);
        if (input.detachedThreadId !== undefined) threadIds.add(input.detachedThreadId);
        return threadIds;
      };

      const writeReleasedRuntimeRequestEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRuntimeRequestEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const now = yield* DateTime.now;
        const status = releasedRuntimeRequestStatusFor(input.reason);
        const reason =
          input.reason === "runtime_error"
            ? "Provider session failed before this runtime request was resolved."
            : "Provider session was closed before this runtime request was resolved.";

        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const threadId of releasedThreadIds(input)) {
          const projection = yield* projectionStore.getThreadRecords(
            threadId,
            ["runtimeRequests"],
            { runtimeRequestStatuses: ["pending"] },
          );
          const releasedRequests = projection.runtimeRequests.filter(
            (request) =>
              request.status === "pending" &&
              request.responseCapability.type === "live" &&
              request.responseCapability.providerSessionId === providerSessionId &&
              DateTime.isLessThanOrEqualTo(request.createdAt, input.releasedAt) &&
              // Shutdown reconciliation decides which questions can survive the lost callback.
              !(input.reason === "server_shutdown" && request.kind === "user_input"),
          );

          if (releasedRequests.length === 0) continue;
          const records = yield* projectionStore.getThreadRecords(
            threadId,
            ["nodes", "turnItems"],
            {
              nodeIds: releasedRequests.map((request) => request.nodeId),
              turnItemRequestIds: releasedRequests.map((request) => request.id),
              turnItemTypes: ["approval_request", "user_input_request"],
            },
          );
          for (const request of releasedRequests) {
            events.push({
              id: yield* idAllocator.allocate.event({
                threadId,
                providerSessionId,
              }),
              type: "runtime-request.updated",
              threadId,
              nodeId: request.nodeId,
              driver: input.entry.runtime.driver,
              occurredAt: now,
              payload: {
                ...request,
                status,
                responseCapability: {
                  type: "not_resumable",
                  reason,
                },
                resolvedAt: now,
              },
            });

            const requestNode = records.nodes.find((node) => node.id === request.nodeId);
            if (requestNode !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId,
                }),
                type: "node.updated",
                threadId,
                ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
                nodeId: requestNode.id,
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...requestNode,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                },
              });
            }

            const turnItem = records.turnItems.find(
              (item) =>
                (item.type === "approval_request" || item.type === "user_input_request") &&
                item.requestId === request.id,
            );
            if (turnItem !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId,
                }),
                type: "turn-item.updated",
                threadId,
                ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
                ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...turnItem,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                  updatedAt: now,
                },
              });
            }
          }
        }

        if (events.length > 0) {
          yield* eventSink.write({ events, releasedRequestSession: providerSessionId });
        }
      });

      // Read the session's provider threads as soon as it leaves the live map, before a
      // replacement reports its own tasks. Keep OpenCode's background work: its background
      // subagents share a server and can outlive the session.
      const readReleasedProviderThreads = Effect.fn(
        "ProviderSessionManager.readReleasedProviderThreads",
      )(
        function* (input: {
          readonly entry: LiveSessionEntry;
          readonly reason: ProviderSessionReleaseReason;
          readonly detachedThreadId?: ThreadId;
        }) {
          if (
            input.reason === "server_shutdown" ||
            input.entry.runtime.backgroundTasksEndWithProcess !== true
          ) {
            return [];
          }
          const providerSessionId = input.entry.runtime.providerSessionId;
          const released = [];
          for (const threadId of releasedThreadIds(input)) {
            const projection = yield* projectionStore.getThreadRecords(threadId, [
              "providerThreads",
            ]);
            const sessionThreads = projection.providerThreads.filter(
              (providerThread) => providerThread.providerSessionId === providerSessionId,
            );
            // Read before subscribers fail: a run's consumer may end this work first.
            const openItems =
              input.reason === "runtime_error" && sessionThreads.length > 0
                ? (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
                    turnItemTypes: lostWorkItemTypes,
                    turnItemStatuses: activeTurnItemStatuses,
                  })).turnItems
                : [];
            for (const providerThread of sessionThreads) {
              const noteLostWork =
                input.reason === "runtime_error" && providerThread.ownerNodeId === null;
              released.push({
                threadId,
                providerSessionId,
                scope: input.entry.scope,
                providerThreadId: providerThread.id,
                providerInstanceId: providerThread.providerInstanceId,
                appThreadId: providerThread.appThreadId,
                nativeThreadId: providerThread.nativeThreadRef?.nativeId,
                driver: providerThread.driver,
                runtimeGeneration: providerThread.runtimeIdentity?.runtimeGeneration,
                capturedTasks: new Map(
                  (providerThread.pendingBackgroundTasks ?? []).map((task) => [task.taskId, task]),
                ),
                noteLostWork,
                lostItems: noteLostWork
                  ? openItems.filter(
                      (item) =>
                        item.providerThreadId === providerThread.id &&
                        (item.type !== "subagent" || item.origin === "provider_native"),
                    )
                  : [],
              });
            }
          }
          return released;
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-roster-read-failed", {
                providerSessionId: input.entry.runtime.providerSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );
      type ReleasedProviderThread = Effect.Success<
        ReturnType<typeof readReleasedProviderThreads>
      >[number];

      const matchesReleasedThread = (
        current: OrchestrationV2ProviderThread,
        released: ReleasedProviderThread,
      ) =>
        current.id === released.providerThreadId &&
        current.providerInstanceId === released.providerInstanceId &&
        current.driver === released.driver &&
        current.providerSessionId === released.providerSessionId &&
        current.appThreadId === released.appThreadId &&
        current.nativeThreadRef?.nativeId === released.nativeThreadId &&
        (current.runtimeIdentity?.runtimeGeneration === released.runtimeGeneration ||
          (released.runtimeGeneration !== undefined &&
            scopeClosures.clearedGeneration(released.scope, released.runtimeGeneration, current)));

      // Dead processes cannot report task endings; stale rosters keep threads Waiting.
      const writeReleasedRosterEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRosterEvents",
      )(function* (released: ReleasedProviderThread) {
        const { threadId, providerSessionId, providerThreadId, capturedTasks } = released;
        if (capturedTasks.size === 0) return [];
        for (let attempt = 0; attempt < 3; attempt++) {
          const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
          const providerThread = projection.providerThreads.find((candidate) =>
            matchesReleasedThread(candidate, released),
          );
          if (providerThread === undefined) return [];
          const tasks = providerThread.pendingBackgroundTasks ?? [];
          const fromReleasedSession = (task: (typeof tasks)[number]) => {
            const captured = capturedTasks.get(task.taskId);
            return (
              captured !== undefined &&
              task.kind === captured.kind &&
              task.nativeItemId === captured.nativeItemId &&
              task.runId === captured.runId &&
              task.attemptId === captured.attemptId
            );
          };
          const remaining = tasks.filter((task) => !fromReleasedSession(task));
          if (remaining.length === tasks.length) return [];
          const unconfirmed =
            providerThread.driver === "cursor"
              ? tasks
                  .filter(fromReleasedSession)
                  .map(({ taskId, runId, attemptId }) => ({ taskId, runId, attemptId }))
              : [];
          const now = yield* DateTime.now;
          // A provider-thread update also selects that conversation on the server and
          // replaying clients. Preserve the current selection in the same writer batch.
          const appThread =
            providerThread.appThreadId === null
              ? null
              : providerThread.appThreadId === threadId
                ? projection.thread
                : yield* projectionStore.findThread(providerThread.appThreadId);
          const { committed } = yield* eventSink.writeIfProviderThreadUnchanged({
            expected: providerThread,
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "provider-thread.updated",
                threadId,
                driver: providerThread.driver,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  pendingBackgroundTasks: remaining,
                  ...(unconfirmed.length === 0
                    ? {}
                    : {
                        unconfirmedBackgroundTasks: [
                          ...(providerThread.unconfirmedBackgroundTasks ?? []),
                          ...unconfirmed,
                        ],
                      }),
                  updatedAt: now,
                },
              },
              ...(appThread !== null && appThread.activeProviderThreadId !== providerThread.id
                ? [
                    {
                      id: yield* idAllocator.allocate.event({
                        threadId: appThread.id,
                        providerSessionId,
                      }),
                      type: "thread.metadata-updated" as const,
                      threadId: appThread.id,
                      occurredAt: now,
                      payload: appThread,
                    },
                  ]
                : []),
            ],
          });
          if (committed) return tasks.filter(fromReleasedSession);
        }
        yield* Effect.logWarning("orchestration-v2.provider-session-release-roster-conflict", {
          providerSessionId,
          providerThreadId,
        });
        return [];
      });

      // Tool calls the dead process started never report an end either, and run finalization
      // keeps them open for a late result. Items started after the release belong to a
      // replacement session.
      const writeReleasedToolCallEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedToolCallEvents",
      )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: releasedToolCallTypes,
            turnItemStatuses: activeTurnItemStatuses,
          })
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.filter(
                (item) =>
                  item.providerThreadId === providerThreadId &&
                  DateTime.isLessThanOrEqualTo(item.startedAt ?? item.updatedAt, releasedAt),
              ),
            ),
          );
        // One write per item: a late completion from the dead session's queued events rejects
        // only the interrupt of its own item, and that item then is no longer open. Read again
        // after each pass: queued events can also store more cut-off items.
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId])),
          });
          for (const item of pending) {
            const now = yield* DateTime.now;
            const node = nodes.find((candidate) => candidate.id === item.nodeId);
            const events: Array<OrchestrationV2DomainEvent> = [];
            if (node !== undefined && isOrchestrationV2WorkActive(node.status)) {
              events.push({
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "node.updated",
                threadId,
                ...(node.runId === null ? {} : { runId: node.runId }),
                nodeId: node.id,
                driver,
                occurredAt: now,
                payload: { ...node, status: "interrupted", completedAt: now },
              });
            }
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "turn-item.updated",
              threadId,
              ...(item.runId === null ? {} : { runId: item.runId }),
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              driver,
              occurredAt: now,
              payload: { ...item, status: "interrupted", completedAt: now, updatedAt: now },
            });
            yield* eventSink.writeIfTurnItemUnchanged({ expected: item, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-tool-call-conflict", {
          providerSessionId,
          providerThreadId,
          openToolCalls: pending.length,
        });
      });

      const readReleasedChild = Effect.fn("ProviderSessionManager.readReleasedChild")(function* (
        childThreadId: ThreadId,
        task: OrchestrationV2Subagent,
        linkedProviderId: ProviderThreadId | null,
      ) {
        return yield* projectionStore
          .getThreadRecords(
            childThreadId,
            ["providerThreads", "nodes", "providerTurns", "turnItems", "subagents"],
            {
              turnItemRunIds: [null],
              turnItemStatuses: activeTurnItemStatuses,
              ...(linkedProviderId !== null
                ? {}
                : {
                    subagentChildThreadIds:
                      task.workflow?.agents.flatMap((member) =>
                        member.state !== "queued" && member.childThreadId !== undefined
                          ? [member.childThreadId]
                          : [],
                      ) ?? [],
                  }),
            },
          )
          .pipe(
            Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
          );
      });

      type ChildProjection = NonNullable<Effect.Success<ReturnType<typeof readReleasedChild>>>;

      const ownsChildSession = (
        child: ChildProjection,
        task: OrchestrationV2Subagent,
        linkedProviderId: ProviderThreadId | null,
        released: ReleasedProviderThread,
        captured: ReadonlyMap<ProviderThreadId, ReleasedProviderThread>,
      ) => {
        const { thread } = child;
        if (
          thread.lineage.relationshipToParent !== "subagent" ||
          thread.lineage.parentThreadId !== task.threadId ||
          thread.creationSource !== "provider" ||
          thread.providerInstanceId !== task.providerInstanceId ||
          task.nativeTaskRef?.driver !== task.driver ||
          task.nativeTaskRef.nativeId === null
        )
          return false;
        if (linkedProviderId === null) {
          // Transcript-only children can acquire an independent session later.
          return (
            thread.activeProviderThreadId === null &&
            !child.providerThreads.some((provider) => provider.appThreadId === thread.id)
          );
        }
        const current = child.providerThreads.find((provider) => provider.id === linkedProviderId);
        const previous = captured.get(linkedProviderId);
        return (
          current !== undefined &&
          current.appThreadId === thread.id &&
          (thread.activeProviderThreadId === null ||
            thread.activeProviderThreadId === current.id) &&
          current.providerInstanceId === task.providerInstanceId &&
          current.driver === task.driver &&
          current.providerSessionId === released.providerSessionId &&
          (previous === undefined
            ? current.runtimeIdentity?.runtimeGeneration === undefined
            : matchesReleasedThread(current, previous))
        );
      };

      const taskItems = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
        new Map(
          items.flatMap((item) =>
            item.type === "subagent" ? [[item.subagentId, item] as const] : [],
          ),
        );

      // Follow the durable ownership tree, including completed ancestors. A runless
      // task needs a proven parent root and its own fork. The parent cannot confer
      // ownership of a rebound child, a queued member or an app-owned delegation.
      const releasedTreeEvents = Effect.fn("ProviderSessionManager.releasedTreeEvents")(function* (
        initial: ReleasedNativeTask,
        parentRun: OrchestrationV2Run | undefined,
        released: ReleasedProviderThread,
        captured: ReadonlyMap<ProviderThreadId, ReleasedProviderThread>,
        releasedAt: DateTime.Utc,
      ) {
        const { providerSessionId, providerInstanceId } = released;
        const events: Array<OrchestrationV2DomainEvent> = [];
        const now = yield* DateTime.now;
        const pending: Array<{
          records: ReleasedNativeTask;
          parentProviderId: ProviderThreadId | null;
        }> = [{ records: initial, parentProviderId: released.providerThreadId }];
        const visited = new Set<ThreadId>([initial.task.threadId]);
        for (const { records: candidate, parentProviderId } of pending) {
          const records = identifyReleasedTask(candidate, released, parentProviderId, releasedAt);
          if (records === undefined) continue;
          const { task, node, item } = records;
          const childId = task.childThreadId;
          // Muse writes the parent provider ID on transcript-only tasks. Codex
          // writes the child's provider ID on both the task and the parent's item.
          const linkedId =
            task.providerThreadId === parentProviderId ? null : task.providerThreadId;
          if (childId !== null && visited.has(childId)) continue;
          const child = childId === null ? null : yield* readReleasedChild(childId, task, linkedId);
          if (
            childId !== null &&
            child === null &&
            (parentRun === undefined ||
              parentRun.id !== task.runId ||
              parentRun.rootNodeId !== task.parentNodeId ||
              !ownsMuseParent(records, released.providerThreadId, idAllocator.derive))
          )
            continue;
          if (child !== null && !ownsChildSession(child, task, linkedId, released, captured))
            continue;
          const providerTurnIds = releasedParentTurnIds(records, child);
          const projected = identifyReleasedExecution(
            records,
            child,
            linkedId,
            parentProviderId,
            releasedAt,
            idAllocator.derive,
            providerTurnIds.length === 0
              ? []
              : (yield* projectionStore.getThreadRecords(task.threadId, ["providerTurns"], {
                  providerTurnIds,
                })).providerTurns,
          );
          const execution = yield* verifyReleasedExecution(task, projected, eventStore.read);
          if (execution === undefined) continue;
          const { roots, nodes, turn: currentTurn, retainedTools } = execution;
          if (child !== null) {
            // Claude creates the fork and parent node, then the task, then the
            // transcript root. An empty fork is distinct from a conflicting root.
            if (
              roots.size === 0 &&
              execution.unwrittenTurnId === undefined &&
              !(
                task.driver === "claudeAgent" &&
                linkedId === null &&
                task.runId !== null &&
                item === undefined &&
                node !== undefined &&
                node.parentNodeId === task.parentNodeId &&
                node.startedAt !== null &&
                task.startedAt !== null &&
                DateTime.toEpochMillis(node.startedAt) === DateTime.toEpochMillis(task.startedAt) &&
                node.providerThreadId === parentProviderId &&
                node.nativeItemRef?.driver === task.driver &&
                node.nativeItemRef.nativeId === task.nativeTaskRef?.nativeId &&
                child.nodes.length === 0 &&
                child.turnItems.length === 0 &&
                child.providerTurns.length === 0
              )
            )
              continue;
            visited.add(child.thread.id);
          }
          const outcome = releasedTaskOutcome(records, currentTurn, now);
          events.push(
            ...(yield* endOrphanedNativeSubagent({
              projection: {
                subagents: [task],
                nodes: node === undefined ? [] : [node],
                turnItems: item === undefined ? [] : [item],
              },
              subagentId: task.id,
              ...outcome,
              now,
              emitted: [],
              allocateEventId: () =>
                idAllocator.allocate.event({ threadId: task.threadId, providerSessionId }),
            })),
          );
          if (child === null) continue;

          const threadId = child.thread.id;
          const scope = { threadId, providerInstanceId, occurredAt: now };
          const allocateEventId = () => idAllocator.allocate.event({ threadId, providerSessionId });
          const owned = new Map(roots);
          for (const entry of child.nodes) {
            const root = roots.get(entry.rootNodeId);
            if (root === undefined) continue;
            if (entry.id !== root.id) {
              if (
                entry.runId !== null ||
                entry.providerThreadId !== linkedId ||
                entry.providerTurnId !== root.providerTurnId ||
                (entry.kind !== "tool_call" &&
                  entry.kind !== "assistant_message" &&
                  entry.kind !== "reasoning") ||
                entry.startedAt === null ||
                (!belongsToReleasedTask(
                  task,
                  entry.startedAt,
                  releasedAt,
                  entry.kind === "tool_call" ? root : undefined,
                ) &&
                  !retainedTools.has(entry.id))
              )
                continue;
              owned.set(entry.id, entry);
            }
            if (!isOrchestrationV2WorkActive(entry.status)) continue;
            const { status, completedAt } =
              entry.id === root.id ? outcome : { status: "interrupted" as const, completedAt: now };
            events.push({
              ...scope,
              id: yield* allocateEventId(),
              type: "node.updated",
              nodeId: entry.id,
              payload: { ...entry, status, completedAt },
            });
          }
          for (const turn of child.providerTurns) {
            if (
              linkedId === null ||
              turn.providerThreadId !== linkedId ||
              turn.runAttemptId !== null ||
              !isOrchestrationV2WorkActive(turn.status) ||
              turn.startedAt === null ||
              !belongsToReleasedTask(task, turn.startedAt, releasedAt)
            )
              continue;
            const root = roots.get(turn.nodeId);
            // Only the validated running turn can precede its own root.
            if (
              root === undefined
                ? turn.id !== execution.unwrittenTurnId
                : root.providerTurnId !== null && root.providerTurnId !== turn.id
            )
              continue;
            events.push({
              ...scope,
              id: yield* allocateEventId(),
              type: "provider-turn.updated",
              nodeId: turn.nodeId,
              payload: { ...turn, status: outcome.status, completedAt: outcome.completedAt },
            });
          }
          for (const work of child.turnItems) {
            const owner = work.nodeId === null ? undefined : owned.get(work.nodeId);
            if (
              owner === undefined ||
              work.providerThreadId !== linkedId ||
              work.providerTurnId !== owner.providerTurnId ||
              (work.type !== "assistant_message" &&
                work.type !== "reasoning" &&
                !releasedToolCallTypes.includes(work.type)) ||
              (!belongsToReleasedTask(
                task,
                work.startedAt ?? work.updatedAt,
                releasedAt,
                owner.kind === "tool_call" ? roots.get(owner.rootNodeId) : undefined,
              ) &&
                retainedTools.get(owner.id) !== work.id)
            )
              continue;
            events.push({
              ...scope,
              id: yield* allocateEventId(),
              type: "turn-item.updated",
              nodeId: owner.id,
              payload: {
                ...work,
                ...("streaming" in work ? { streaming: false } : {}),
                status: "interrupted",
                completedAt: now,
                updatedAt: now,
              },
            });
          }

          const items = taskItems(child.turnItems);
          for (const nested of child.subagents) {
            if (nested.runId !== null || nested.childThreadId === null) continue;
            const member = task.workflow?.agents.find(
              (agent) => agent.childThreadId === nested.childThreadId,
            );
            if (
              linkedId === null
                ? member === undefined
                : nested.providerThreadId === null || nested.providerThreadId === linkedId
            )
              continue;
            pending.push({
              records: {
                task: nested,
                node: nodes.get(nested.id),
                parentRoots: roots,
                item: items.get(nested.id),
                ...(member === undefined ? {} : { member }),
              },
              parentProviderId: linkedId,
            });
          }
        }
        return events;
      });

      const writeReleasedSubagentEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSubagentEvents",
      )(function* (
        released: ReleasedProviderThread,
        captured: ReadonlyMap<ProviderThreadId, ReleasedProviderThread>,
        releasedAt: DateTime.Utc,
      ) {
        const { threadId, providerThreadId } = released;
        // The parent projection also exposes its children's provider threads.
        // Start from its own provider and validate each linked thread in the walk.
        if (released.appThreadId !== threadId) return;
        const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["subagent"],
          turnItemStatuses: activeTurnItemStatuses,
        });
        const items = taskItems(turnItems);
        const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
          subagentOrigin: "provider_native",
        });
        const candidates = subagents.filter(
          (task) =>
            task.origin === "provider_native" &&
            task.remoteChild === undefined &&
            task.providerInstanceId === released.providerInstanceId &&
            task.driver === released.driver &&
            (isOrchestrationV2WorkActive(task.status) ||
              items.has(task.id) ||
              task.childThreadId !== null),
        );
        if (candidates.length === 0) return;
        const { runs, nodes } = yield* projectionStore.getThreadRecords(
          threadId,
          ["runs", "nodes"],
          {
            runIds: candidates.flatMap((task) => (task.runId === null ? [] : [task.runId])),
            nodeIds: candidates.map((task) => task.id),
          },
        );
        const owners = new Map(runs.map((run) => [run.id, run]));
        const nodesById = new Map(nodes.map((node) => [node.id, node]));
        for (const task of candidates) {
          const item = items.get(task.id);
          const run = task.runId === null ? undefined : owners.get(task.runId);
          // An itemless task or an item naming a child provider needs the
          // launching run as independent proof of the parent session.
          if (
            run === undefined
              ? item?.providerThreadId !== providerThreadId
              : run.status === "queued" ||
                run.providerThreadId !== providerThreadId ||
                run.providerInstanceId !== released.providerInstanceId
          )
            continue;
          const events = yield* releasedTreeEvents(
            { task, item, node: nodesById.get(task.id) },
            run,
            released,
            captured,
            releasedAt,
          );
          if (events.length > 0) {
            const committed = yield* eventSink.writeIfSubagentUnchanged({ expected: task, events });
            if (!committed) {
              yield* Effect.logWarning(
                "orchestration-v2.provider-session-release-subagent-conflict",
                {
                  providerSessionId: released.providerSessionId,
                  providerThreadId,
                  subagentId: task.id,
                },
              );
            }
          }
        }
      });

      const settleLeftoverSubagentOutcome = Effect.fn(
        "ProviderSessionManager.settleLeftoverSubagentOutcome",
      )(function* (
        released: {
          readonly threadId: ThreadId;
          readonly providerSessionId: ProviderSessionId;
          readonly providerThreadId: ProviderThreadId;
          readonly driver: ProviderDriverKind;
        },
        loadedAt: DateTime.Utc,
        ended: {
          readonly subagentId: string;
          readonly outcome: ProviderAdapter.ProviderAdapterSubagentOutcome;
        },
      ) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = Effect.gen(function* () {
          const { subagents, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["subagents", "turnItems"],
            {
              subagentStatuses: ACTIVE_SUBAGENT_STATUSES,
              turnItemTypes: ["subagent"],
              turnItemStatuses: activeTurnItemStatuses,
            },
          );
          const cutOff = subagents.filter((subagent) => {
            if (
              subagent.id !== ended.subagentId ||
              subagent.origin !== "provider_native" ||
              subagent.driver !== driver ||
              (subagent.parked !== true && !isOrchestrationV2WorkActive(subagent.status)) ||
              DateTime.isGreaterThan(
                subagent.parked ? subagent.updatedAt : (subagent.startedAt ?? subagent.updatedAt),
                loadedAt,
              )
            ) {
              return false;
            }
            const item = turnItems.find(
              (candidate) => candidate.type === "subagent" && candidate.subagentId === subagent.id,
            );
            return item === undefined || item.providerThreadId === providerThreadId;
          });
          if (cutOff.length === 0) return { subagents: [], turnItems, nodes: [] };
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: cutOff.map((subagent) => subagent.id),
          });
          const owned = cutOff.filter(
            (subagent) =>
              !subagent.parked ||
              nodes.some(
                (node) => node.id === subagent.id && node.providerThreadId === providerThreadId,
              ),
          );
          return { subagents: owned, turnItems, nodes };
        });
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.subagents.length > 0; pass++) {
          for (const subagent of pending.subagents) {
            const now = yield* DateTime.now;
            const allocateEventId = () =>
              idAllocator.allocate.event({ threadId, providerSessionId });
            const events = yield* endOrphanedNativeSubagent({
              projection: pending,
              subagentId: subagent.id,
              ...ended.outcome,
              now,
              emitted: [],
              allocateEventId,
            });
            if (!subagent.parked && subagent.childThreadId !== null) {
              const child = yield* projectionStore
                .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
                  turnItemRunIds: [null],
                  turnItemStatuses: activeTurnItemStatuses,
                })
                .pipe(
                  Effect.catchTags({
                    ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                  }),
                );
              if (child !== null) {
                events.push(
                  ...(yield* endRunlessRootTurns({
                    threadId: subagent.childThreadId,
                    providerInstanceId: subagent.providerInstanceId,
                    // A root started later belongs to the subagent's next run.
                    projection: {
                      ...child,
                      nodes: child.nodes.filter(
                        ({ startedAt }) =>
                          startedAt === null ||
                          DateTime.isLessThanOrEqualTo(startedAt, ended.outcome.completedAt),
                      ),
                    },
                    status: ended.outcome.status,
                    completedAt: ended.outcome.completedAt,
                    now,
                    emitted: events,
                    allocateEventId,
                  })),
                );
              }
            }
            yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
          }
          pending = yield* readCutOff;
        }
      });

      // A subagent can outlive the session that watched it. Its end is asked for once its thread
      // is loaded again.
      const settleLeftoverSubagents = Effect.fn("ProviderSessionManager.settleLeftoverSubagents")(
        function* (
          runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
          threadId: ThreadId,
          providerThread: OrchestrationV2ProviderThread,
          loadedAt: DateTime.Utc,
        ) {
          const { subagentOutcome, driver, providerSessionId } = runtime;
          if (subagentOutcome === undefined) return;
          const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
            subagentStatuses: ACTIVE_SUBAGENT_STATUSES,
          });
          const settle = Effect.fnUntraced(function* (subagent: OrchestrationV2Subagent) {
            const { childThreadId, startedAt } = subagent;
            if (
              subagent.origin !== "provider_native" ||
              subagent.providerInstanceId !== runtime.instanceId ||
              childThreadId === null ||
              startedAt === null ||
              DateTime.isGreaterThan(startedAt, loadedAt)
            )
              return;
            const child = (yield* projectionStore.getThreadRecords(childThreadId, [
              "providerThreads",
            ])).providerThreads.find((thread) => thread.id === subagent.providerThreadId);
            const nativeThreadId = child?.nativeThreadRef?.nativeId;
            if (nativeThreadId == null) return;
            const outcome = yield* subagentOutcome({
              providerThread,
              subagentId: subagent.id,
              nativeThreadId,
              startedAt,
            });
            if (outcome === undefined) return;
            yield* settleLeftoverSubagentOutcome(
              { threadId, providerSessionId, providerThreadId: providerThread.id, driver },
              loadedAt,
              { subagentId: subagent.id, outcome },
            );
          });
          yield* Effect.forEach(
            subagents,
            (subagent) =>
              settle(subagent).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.leftover-subagent-settle-failed", {
                    threadId,
                    subagentId: subagent.id,
                    cause,
                  }),
                ),
              ),
            { concurrency: "unbounded", discard: true },
          );
        },
      );

      // Like restart recovery: an unexpected exit records the work it cancelled on the run that
      // started it and wakes that run, so the agent restarts awaited work instead of waiting on it.
      const writeReleasedWorkNote = Effect.fn("ProviderSessionManager.writeReleasedWorkNote")(
        function* (
          released: Pick<
            ReleasedProviderThread,
            "threadId" | "providerSessionId" | "providerThreadId" | "lostItems"
          > & {
            readonly lostTasks: NonNullable<
              OrchestrationV2ProviderThread["pendingBackgroundTasks"]
            >;
            readonly releasedAt?: DateTime.Utc;
          },
          runOrdinalOfTask?: (taskId: string) => number | undefined,
        ) {
          const { threadId, providerSessionId, lostItems, releasedAt } = released;
          if (released.lostTasks.length === 0 && lostItems.length === 0) return;
          const { runs, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["runs", "turnItems"],
            { turnItemTypes: lostWorkItemTypes, turnItemStatuses: lostTurnItemStatuses },
          );
          const lostTasks = released.lostTasks.map((task) => {
            const ordinal = task.runId === undefined ? runOrdinalOfTask?.(task.taskId) : undefined;
            const owner =
              ordinal === undefined ? undefined : runs.find((run) => run.ordinal === ordinal);
            return owner === undefined ? task : { ...task, runId: owner.id };
          });
          // Either this release or the run's consumer ended it; a late completion means it finished.
          const lostItemIds = new Set(lostItems.map((item) => item.id));
          const coveredTasks = new Set<OrchestrationV2PendingBackgroundTask>();
          const lostItemWork = turnItems.flatMap((item) => {
            const work = lostItemIds.has(item.id) ? cancelledTurnItemWork(item) : undefined;
            const providerThreadId = awaitingProviderThreadId(item, runs);
            if (work === undefined || providerThreadId == null) return [];
            const task = rosterTaskOfItem(item, lostTasks);
            // A subagent's shell also stands for the subagent that waits on it.
            if (task !== undefined && task.parentTaskId === undefined) coveredTasks.add(task);
            return [{ providerThreadId, work: withRosterTask(work, task) }];
          });
          const lost = [
            ...lostTasks
              .filter((task) => !coveredTasks.has(task))
              .map((task) => ({
                providerThreadId: released.providerThreadId,
                work: cancelledRosterTaskWork(task),
              })),
            ...lostItemWork,
          ];
          const workByRun = new Map<RunId, { run: OrchestrationV2Run; work: Array<Work> }>();
          for (const { providerThreadId, work } of lost) {
            const run = latestStartedRun(runs, providerThreadId);
            if (
              run === undefined ||
              (releasedAt !== undefined &&
                run.startedAt !== null &&
                DateTime.isGreaterThan(run.startedAt, releasedAt))
            )
              continue;
            const entry = workByRun.get(run.id) ?? { run, work: [] };
            entry.work.push(work);
            workByRun.set(run.id, entry);
          }
          if (workByRun.size === 0) return;
          const now = yield* DateTime.now;
          const events: Array<OrchestrationV2DomainEvent> = [];
          const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
          for (const { run, work } of workByRun.values()) {
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "run.background-work-cancelled",
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                runId: run.id,
                restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
                  run.restartCancelledBackgroundWork ?? [],
                  work,
                ),
              },
            });
            effects.push({
              id: `effect:restart-continuation:${run.id}`,
              commandId: CommandId.make(`command:provider-exit-continuation:${run.id}`),
              threadId,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: run.id,
                cause: "provider_exit",
              },
            });
          }
          yield* eventSink.writeWithEffects({ events, effects });
        },
      );

      const writeReleasedBackgroundWorkEvents = (
        entry: LiveSessionEntry,
        released: ReadonlyArray<ReleasedProviderThread>,
        releasedAt: DateTime.Utc,
        phase: "release" | "drain",
      ) => {
        const sessionId = entry.runtime.providerSessionId;
        return sessionStatus.withLock(
          sessionId,
          Effect.gen(function* () {
            // Publication of a replacement under the same id takes this lock too.
            const generation = latestOpenGeneration.get(sessionKey(sessionId));
            if (generation !== undefined && generation !== entry.openGeneration) return;
            const captured = new Map(released.map((thread) => [thread.providerThreadId, thread]));
            for (const thread of released) {
              if (shutdownSignal.received) return;
              // Revalidate the owner and all affected rows on one writer snapshot. A
              // terminal or rebind cannot interleave with the parent and child updates.
              yield* eventSink.withProviderBatch(
                Effect.gen(function* () {
                  const { providerThreads } = yield* projectionStore.getThreadRecords(
                    thread.threadId,
                    ["providerThreads"],
                    { providerThreadIds: [thread.providerThreadId] },
                  );
                  const owner = providerThreads.find((current) =>
                    matchesReleasedThread(current, thread),
                  );
                  if (owner === undefined) return;
                  const lostTasks =
                    phase === "release" ? yield* writeReleasedRosterEvents(thread) : [];
                  yield* writeReleasedToolCallEvents(thread, releasedAt);
                  yield* writeReleasedSubagentEvents(thread, captured, releasedAt);
                  if (phase === "release" && thread.noteLostWork) {
                    yield* writeReleasedWorkNote({ ...thread, lostTasks, releasedAt });
                  }
                }),
              );
            }
          }),
        );
      };

      const writeReleaseRecords = (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) =>
        Effect.all(
          [
            Effect.exit(writeReleasedSessionEvents(input)),
            Effect.exit(
              writeReleasedRuntimeRequestEvents(input).pipe(
                input.entry.requestEventPermit.withPermits(1),
              ),
            ),
          ],
          { concurrency: 1 },
        ).pipe(Effect.flatMap(Exit.asVoidAll));

      // Retry after removal from the live map; later releases cannot clear stale ready sessions and approvals.
      const retryReleaseRecords = <E>(
        providerSessionId: ProviderSessionId,
        write: Effect.Effect<void, E>,
      ) => {
        const attempt = Effect.gen(function* () {
          const exit = yield* Effect.exit(sessionOpen.withLock(providerSessionId, write));
          if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
          yield* Effect.logWarning("orchestration-v2.provider-session-release-records-failed", {
            providerSessionId,
            cause: exit.cause,
          });
          // SQL commit failures are defects; retry every cause except interruption.
          return yield* Effect.fail(exit.cause);
        });
        return attempt.pipe(
          // oxlint-disable-next-line t3code/no-unbounded-retry -- release records must land or stale sessions and approvals stay; runs in the releaseRecordRetries fiber set until its scope closes
          Effect.retry({
            schedule: Schedule.exponential("1 second").pipe(
              Schedule.modifyDelay(({ duration }) =>
                Effect.succeed(Duration.min(duration, Duration.seconds(30))),
              ),
            ),
          }),
          Effect.delay("1 second"),
          FiberSet.run(releaseRecordRetries),
        );
      };

      const logReleaseFailure =
        (providerSessionId: ProviderSessionId) =>
        <E, R>(release: Effect.Effect<void, E, R>) =>
          release.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-failed", {
                providerSessionId,
                cause,
              }),
            ),
          );

      // A request the event pump is persisting for this runtime lands before
      // the cutoff, and once the entry is gone the pump persists no more for
      // it.
      const removeLiveEntry = Effect.fn("ProviderSessionManager.removeLiveEntry")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly onlyIfIdleFiber?: Fiber.Fiber<unknown, unknown>;
          readonly onlyIfRuntime?: ProviderAdapterSessionRuntime;
          readonly credentialOwner?: ProviderSessionClosureMatch;
          readonly drainSubscribers?: boolean;
          readonly keepIfBusyOtherThan?: OwnBusyTurns;
          readonly keepIf?: Effect.Effect<boolean>;
        }): Effect.fn.Return<readonly [Option.Option<LiveSessionEntry>, DateTime.Utc]> {
          const key = sessionKey(input.providerSessionId);
          const candidate = (yield* Ref.get(sessions)).get(key);
          if (
            candidate === undefined ||
            (input.credentialOwner !== undefined &&
              !matchesProviderSessionCredentials(candidate.credentialOwner, input.credentialOwner))
          ) {
            return [Option.none<LiveSessionEntry>(), yield* DateTime.now] as const;
          }
          const remove = (keepRequested: boolean) =>
            Effect.zip(
              Ref.modify(sessions, (current) => {
                const existing = current.get(key);
                if (existing !== candidate) {
                  return [existing === undefined ? "gone" : "changed", current] as const;
                }
                if (
                  (input.onlyIfIdleFiber !== undefined &&
                    (existing.busyTurns.size > 0 ||
                      existing.idleFiber !== input.onlyIfIdleFiber ||
                      retirements.pendingTransferForScope(existing.scope))) ||
                  (input.onlyIfRuntime !== undefined && existing.runtime !== input.onlyIfRuntime)
                ) {
                  return ["kept", current] as const;
                }
                const own = input.keepIfBusyOtherThan;
                if (
                  keepRequested ||
                  (own !== undefined &&
                    [...existing.busyTurns].some((turnKey) => !isOwnBusyTurn(turnKey, own)))
                ) {
                  if (own === undefined) return ["kept", current] as const;
                  // The caller settled its own turns; one whose end never arrives must not keep
                  // the session from going idle once the turn it was kept for ends.
                  const kept = new Map(current);
                  kept.set(key, {
                    ...existing,
                    busyTurns: new Set(
                      [...existing.busyTurns].filter((turnKey) => !isOwnBusyTurn(turnKey, own)),
                    ),
                  });
                  return ["kept", kept] as const;
                }
                retirements.retain({
                  source: existing.runtime,
                  scope: existing.scope,
                  providerSessionId: input.providerSessionId,
                  threadIds: existing.attachedThreadIds,
                  kind: "session",
                  sessionWide: true,
                  bindings: [],
                });
                if (input.drainSubscribers === true) drainingRuntimes.add(existing.runtime);
                const updated = new Map(current);
                updated.delete(key);
                return ["removed", updated] as const;
              }),
              DateTime.now,
            );
          const [outcome, releasedAt] = yield* (input.keepIf ?? Effect.succeed(false)).pipe(
            Effect.flatMap(remove),
            candidate.requestEventPermit.withPermits(1),
          );
          if (outcome === "changed") return yield* removeLiveEntry(input);
          if (outcome === "removed") yield* observeResidency("removed");
          return [
            outcome === "removed" ? Option.some(candidate) : Option.none<LiveSessionEntry>(),
            releasedAt,
          ] as const;
        },
      );

      // Scope close can wedge on a misbehaving adapter finalizer (e.g. a
      // provider process that never yields its message stream).
      const scopeClosures = yield* makeProviderSessionClosures(dutyRelease.retry);
      const closeManagedScope = (scope: Scope.Closeable) =>
        Effect.suspend(() => {
          const owner = lifecycleOwners.get(scope);
          if (owner !== undefined) owner.active = false;
          // Late successful native completion drains the captured handles only.
          const retired = retirements
            .completeScope(scope)
            .pipe(Effect.andThen(dutyRelease.drained([scope])));
          return Scope.close(scope, Exit.void).pipe(
            Effect.tap(() => retired),
            // Jones: a failed close keeps the writer fence until its processes provably exited.
            Effect.onError(() => {
              const lateRetirement = owner?.runtime?.awaitLateRetirement;
              return lateRetirement === undefined
                ? Effect.sync(() => retirements.markUnprovable(scope))
                : scopeClosures
                    .expectLateProof(scope)
                    .pipe(
                      Effect.flatMap((proved) =>
                        lateRetirement.pipe(
                          Effect.andThen(retired),
                          Effect.andThen(proved),
                          Effect.forkDetach,
                        ),
                      ),
                    );
            }),
          );
        });
      const closeScopeWithin = Effect.fn("ProviderSessionManager.closeScopeWithin")(function* (
        scope: Scope.Closeable,
        annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
      ) {
        return yield* scopeClosures.closeWithin(scope, closeManagedScope(scope), annotations);
      });
      const isLiveScope = (scope: Scope.Closeable) =>
        Ref.get(sessions).pipe(
          Effect.map((current) => [...current.values()].some((entry) => entry.scope === scope)),
        );

      const releaseEntry = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly detachedThreadId?: ThreadId;
        readonly cancelIdleFiber?: boolean;
        readonly onlyIfIdleFiber?: Fiber.Fiber<unknown, unknown>;
        readonly onlyIfRuntime?: ProviderAdapterSessionRuntime;
        readonly credentialOwner?: ProviderSessionClosureMatch;
        readonly keepIfBusyOtherThan?: OwnBusyTurns;
        readonly keepIf?: Effect.Effect<boolean>;
        readonly retireProcess?: boolean;
        readonly gracefulSubscribers?: boolean;
        readonly eventStreamCause?: Cause.Cause<ProviderAdapter.ProviderAdapterError>;
      }) =>
        Effect.acquireUseRelease(
          removeLiveEntry({
            ...input,
            drainSubscribers:
              input.gracefulSubscribers === true ||
              (input.reason === "runtime_error" && input.eventStreamCause !== undefined),
          }),
          ([entry, releasedAt]) =>
            Effect.gen(function* () {
              // Jones: a release that finds no live entry still waits, within the
              // shared scope-close budget, for a pending session or opening retirement.
              if (Option.isNone(entry)) {
                // Credential retirement joins a matching close that a concurrent release owns,
                // within the same budget as that release. A failed close fails this release.
                if (input.credentialOwner !== undefined) {
                  return yield* scopeClosures
                    .joinReleased(input.providerSessionId, input.credentialOwner, isLiveScope)
                    .pipe(Effect.timeoutOption(PROVIDER_SCOPE_CLOSE_TIMEOUT_MS), Effect.asVoid);
                }
                const pending =
                  retirements.find(input.providerSessionId, undefined, "session") ??
                  retirements.find(input.providerSessionId, undefined, "opening");
                if (pending !== undefined)
                  yield* Deferred.await(pending.completion).pipe(
                    Effect.timeoutOption(PROVIDER_SCOPE_CLOSE_TIMEOUT_MS),
                    Effect.asVoid,
                  );
                return;
              }
              return yield* Option.match(entry, {
                onNone: () => Effect.void,
                onSome: (entry) =>
                  Effect.gen(function* () {
                    // First, so a session opened while this one closes gets a new process.
                    if (input.retireProcess === true) {
                      yield* entry.runtime.retireProcess ?? Effect.void;
                    }
                    yield* runtimeUseGuard.sealRuntime(entry.runtime);
                    const detachedThread =
                      input.detachedThreadId === undefined
                        ? {}
                        : { detachedThreadId: input.detachedThreadId };
                    const releasedProviderThreads = yield* readReleasedProviderThreads({
                      entry,
                      reason: input.reason,
                      ...detachedThread,
                    });
                    if (input.cancelIdleFiber !== false) {
                      yield* cancelIdleFiber(entry.idleFiber);
                    }
                    // An earlier drain is covered by the post-close scan. A later one can
                    // persist more items, but cannot by itself prove the process ended.
                    const afterDrain = Effect.gen(function* () {
                      if (yield* scopeClosures.closedSuccessfully(entry.scope)) {
                        yield* writeReleasedBackgroundWorkEvents(
                          entry,
                          releasedProviderThreads,
                          releasedAt,
                          "drain",
                        );
                      }
                    }).pipe(logReleaseFailure(input.providerSessionId));
                    if (input.gracefulSubscribers === true) {
                      yield* endSubscribers(entry, afterDrain);
                    } else if (input.reason === "server_shutdown") {
                      yield* interruptSubscribers(entry);
                    } else {
                      yield* failSubscribers(
                        entry,
                        input.detail ?? `Provider session released: ${input.reason}.`,
                        afterDrain,
                        input.eventStreamCause,
                        input.detachedThreadId,
                        input.reason === "runtime_error" && input.eventStreamCause !== undefined,
                      );
                    }
                    const closeExit = yield* closeScopeWithin(entry.scope, {
                      providerSessionId: input.providerSessionId,
                      reason: input.reason,
                    });
                    const records = writeReleaseRecords({
                      entry,
                      reason: input.reason,
                      ...(input.detail === undefined ? {} : { detail: input.detail }),
                      releasedAt,
                      ...detachedThread,
                    });
                    const persist = <E>(write: Effect.Effect<void, E>) =>
                      write.pipe(
                        Effect.onError(() => retryReleaseRecords(input.providerSessionId, write)),
                      );
                    const recorded = yield* Effect.exit(persist(records));
                    // Release invalidates live callbacks even if native teardown is unconfirmed.
                    // A late close must reconcile only the work captured by this release.
                    if (releasedProviderThreads.length > 0) {
                      const reconcile = persist(
                        writeReleasedBackgroundWorkEvents(
                          entry,
                          releasedProviderThreads,
                          releasedAt,
                          "release",
                        ),
                      );
                      if (Option.isNone(closeExit) || Exit.isFailure(closeExit.value)) {
                        yield* Effect.gen(function* () {
                          if (
                            yield* scopeClosures.closedSuccessfully(entry.scope, { wait: true })
                          ) {
                            yield* reconcile;
                          }
                        }).pipe(
                          logReleaseFailure(input.providerSessionId),
                          FiberSet.run(releaseRecordRetries),
                        );
                      } else {
                        yield* reconcile;
                      }
                    }
                    if (Exit.isFailure(recorded)) return yield* recorded;
                    if (Option.isSome(closeExit) && Exit.isFailure(closeExit.value)) {
                      return yield* Effect.failCause(closeExit.value.cause);
                    }
                  }).pipe(
                    withMetrics({
                      counter: providerSessionsTotal,
                      attributes: {
                        provider: entry.runtime.driver,
                        operation: "release",
                        reason: input.reason,
                      },
                    }),
                  ),
              });
            }),
          ([entry]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              onSome: (entry) =>
                // An interrupted release can own the retirement before it starts closing.
                // Start the same close here if the release failed before reaching it.
                scopeClosures
                  .start(
                    entry.scope,
                    interruptSubscribers(entry).pipe(
                      Effect.ensuring(closeManagedScope(entry.scope)),
                    ),
                  )
                  .pipe(
                    Effect.andThen(Effect.sync(() => drainingRuntimes.delete(entry.runtime))),
                    Effect.andThen(Ref.get(sessions)),
                    Effect.flatMap((current) =>
                      Effect.forEach(
                        entry.mcpCredentialIdByThread,
                        ([threadId, mcpCredentialId]) => {
                          // Only holders of this credential may prevent its revocation; stale credentials must not leak it.
                          const heldElsewhere =
                            isMcpCredentialReserved(threadId, mcpCredentialId) ||
                            Array.from(current.values()).some(
                              (other) =>
                                other !== entry &&
                                (other.attachedThreadIds.has(threadId) ||
                                  other.mcpCredentialIdByThread.get(threadId) === mcpCredentialId),
                            );
                          return heldElsewhere
                            ? Effect.void
                            : clearMcpSession(threadId, mcpCredentialId);
                        },
                        { discard: true },
                      ),
                    ),
                  ),
            }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionReleaseError({
                providerSessionId: input.providerSessionId,
                reason: input.reason,
                cause,
              }),
            ),
          ),
        );

      const retainThreadForWorkMode = WorkModeRetention.makeWorkModeRetentionProbe({
        enabled: Option.isNone(serverSettings)
          ? Effect.succeed(false)
          : serverSettings.value.getSettings.pipe(
              Effect.map((settings) => settings.workModeEnabled),
            ),
        projection: (threadId) => projectionStore.getThreadProjection(threadId),
      });

      const releaseIfStillIdle = Effect.fn("ProviderSessionManager.releaseIfStillIdle")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly idleFiber: Fiber.Fiber<unknown, unknown>;
          readonly onlyIfRuntime?: ProviderAdapterSessionRuntime;
          /** A caller that holds up a turn checks once instead of waiting out Work mode retention. */
          readonly once?: boolean;
        }): Effect.fn.Return<void | "retry"> {
          const current = yield* Ref.get(sessions);
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            (input.onlyIfRuntime !== undefined && entry.runtime !== input.onlyIfRuntime) ||
            entry.busyTurns.size > 0 ||
            entry.idleFiber !== input.idleFiber ||
            retirements.pendingTransferForScope(entry.scope)
          ) {
            return;
          }
          // Capture runtime identity before yielding; replacements can reuse the session id.
          const probedRuntime = entry.runtime;
          const hasPendingRuntimeWork =
            probedRuntime.hasPendingBackgroundWork === undefined
              ? false
              : yield* probedRuntime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(false)),
                );
          const runtimeProcessBound =
            hasPendingRuntimeWork && probedRuntime.backgroundTasksEndWithProcess === true;
          // Closing a session stops its agent scope and descendant tracker, which would kill a
          // dev server the agent started while its thread is still active.
          const hasListeningAgentServer = runtimeProcessBound
            ? false
            : yield* hasListeningAgentServerFor(entry.attachedThreadIds, input.providerSessionId);
          const holdsSkillHooks =
            probedRuntime.holdsSkillHooks !== undefined && (yield* probedRuntime.holdsSkillHooks);
          const hasPendingWork =
            hasPendingRuntimeWork ||
            hasListeningAgentServer ||
            holdsSkillHooks ||
            // Releasing the session drops its background copies, while preparing and once ready.
            (yield* Ref.get(entry.preparingCompactions)) > 0 ||
            (yield* Ref.get(entry.readyCompactions)).size > 0 ||
            // Closing now would skip the archive of a child whose parent has not taken its result.
            Option.isSome(
              yield* Effect.findFirst(entry.idleThreadUnloads.values(), ({ threadId }) =>
                delegatedChildArchive(threadId).pipe(
                  Effect.map((child) => child === "awaiting_delivery"),
                ),
              ),
            ) ||
            // agy resumed in a new process tells the agent that a restart stopped its subagents.
            // Runtimes without their own idle time still close, so waiting parents free memory.
            (probedRuntime.idleTimeoutMs !== undefined &&
              Option.isSome(
                yield* Effect.findFirst(entry.attachedThreadIds, (threadId) =>
                  readDelegatedTaskWait(threadId).pipe(
                    Effect.map(({ waiting }) => waiting),
                    Effect.orElseSucceed(() => false),
                  ),
                ),
              ));
          if (hasPendingWork) {
            const now = yield* Clock.currentTimeMillis;
            const pinnedSinceMs = entry.pinnedSinceMs ?? now;
            // Closing the process would kill work that ends with it, so only cap pins it would survive.
            const processBound = runtimeProcessBound || hasListeningAgentServer || holdsSkillHooks;
            if (processBound || now - pinnedSinceMs < maxIdlePinMs) {
              const shouldContinuePin = yield* Ref.modify(sessions, (latest) => {
                const latestEntry = latest.get(key);
                if (
                  latestEntry === undefined ||
                  latestEntry.busyTurns.size > 0 ||
                  latestEntry.idleFiber !== input.idleFiber ||
                  latestEntry.runtime !== probedRuntime
                ) {
                  return [false, latest] as const;
                }
                const updated = new Map(latest);
                updated.set(key, { ...latestEntry, pinnedSinceMs });
                return [true, updated] as const;
              });
              if (!shouldContinuePin) {
                return;
              }
              yield* observeResidency("idle_deferred");
              yield* Effect.logInfo("orchestration-v2.driver-session.idle-release-deferred", {
                providerSessionId: input.providerSessionId,
                pinnedForMs: now - pinnedSinceMs,
                ...(hasListeningAgentServer ? { listeningAgentServer: true } : {}),
                ...(holdsSkillHooks ? { skillHooks: true } : {}),
              });
              return "retry";
            }
            yield* Effect.logWarning("orchestration-v2.driver-session.idle-release-pin-expired", {
              providerSessionId: input.providerSessionId,
              pinnedForMs: now - pinnedSinceMs,
            });
          }
          const retainForWorkMode = yield* Effect.findFirst(entry.attachedThreadIds, (threadId) =>
            retainThreadForWorkMode(threadId, input.providerSessionId, probedRuntime.instanceId),
          );
          if (Option.isSome(retainForWorkMode)) {
            const latest = (yield* Ref.get(sessions)).get(key);
            if (
              latest?.runtime !== probedRuntime ||
              latest.busyTurns.size > 0 ||
              latest.idleFiber !== input.idleFiber
            )
              return;
            if (input.once === true) return "retry";
            yield* Effect.sleep(Duration.millis(WorkModeRetention.WORK_MODE_RETENTION_RECHECK_MS));
            return yield* releaseIfStillIdle(input);
          }
          // Closing skips the threads' own idle unloads, so archive delivered children first.
          yield* Effect.forEach(
            entry.idleThreadUnloads,
            ([providerThreadId, pending]) =>
              unloadIdleThread({
                providerSessionId: input.providerSessionId,
                threadId: pending.threadId,
                providerThreadId,
                generation: pending.generation,
                archiveOnly: true,
                onlyIfRuntime: probedRuntime,
              }),
            { discard: true },
          );
          // Adapter probes yield; guard busyTurns and idleFiber atomically when removing the entry.
          yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: "idle_timeout",
            cancelIdleFiber: false,
            onlyIfIdleFiber: input.idleFiber,
            onlyIfRuntime: probedRuntime,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
            Effect.uninterruptible,
          );
        },
      );

      // An open connection dies when its network is gone, or when a tunnel (an interface without a
      // hardware address) takes over or ends. It usually lives on between two network cards.
      // A sandbox can forbid the list, and then no connection counts as dead.
      const areOnNetworkCards = (...addresses: ReadonlyArray<string | undefined>) =>
        Effect.sync(() => {
          const entries = Object.values(networkInterfaces()).flat();
          const cards = entries.filter((entry) => entry?.mac !== "00:00:00:00:00:00");
          return addresses.every((address) => cards.some((card) => card?.address === address));
        }).pipe(Effect.catchCause(() => Effect.succeed(true)));

      // After a network change an agent waits minutes for an answer on its dead connection. This runs
      // the idle release now, with its guards for background work and dev servers. The timer it
      // overtakes may be releasing already, so it is left to find its work done.
      const dropIdleConnection = Effect.fn("ProviderSessionManager.dropIdleConnection")(function* (
        entry: LiveSessionEntry,
        threadId: ThreadId,
      ) {
        const { providerSessionId } = entry.runtime;
        const onlyIfRuntime = entry.runtime;
        if (!entry.supportsMultipleProviderThreads && entry.idleFiber !== null) {
          yield* releaseIfStillIdle({
            providerSessionId,
            idleFiber: entry.idleFiber,
            onlyIfRuntime,
            once: true,
          });
        }
        for (const [providerThreadId, { threadId: owner, generation }] of entry.idleThreadUnloads) {
          if (owner !== threadId) continue;
          yield* unloadIdleThread({
            providerSessionId,
            threadId,
            providerThreadId,
            generation,
            onlyIfRuntime,
            once: true,
          });
        }
      });

      const withActivityError = <A, E, R>(
        providerSessionId: ProviderSessionId,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, ProviderSessionActivityError, R> =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionActivityError({
                providerSessionId,
                cause,
              }),
            ),
          ),
        );

      // Provider activity restarts the pin budget, so background work that keeps
      // reporting progress is never cut off; only work that outlives the process
      // and went silent for maxIdlePinMs is released. Progress events can be
      // frequent, so keep this untraced.
      const scheduleIdleReleaseInternal = Effect.fnUntraced(function* (
        providerSessionId: ProviderSessionId,
        options?: {
          readonly providerActivity?: boolean;
          readonly onlyIfRuntime?: ProviderAdapterSessionRuntime;
        },
      ) {
        const key = sessionKey(providerSessionId);
        const current = yield* Ref.get(sessions);
        const entry = current.get(key);
        if (
          entry === undefined ||
          entry.busyTurns.size > 0 ||
          retirements.pendingTransferForScope(entry.scope) ||
          (options?.onlyIfRuntime !== undefined && entry.runtime !== options.onlyIfRuntime)
        ) {
          return;
        }

        // A pending update can skip the timer. Register the checking fiber before it can release.
        yield* Effect.gen(function* () {
          const idleFiber = yield* Effect.fiber;
          const previous = yield* Ref.modify(sessions, (latest) => {
            const latestEntry = latest.get(key);
            if (
              latestEntry?.runtime !== entry.runtime ||
              latestEntry.busyTurns.size > 0 ||
              retirements.pendingTransferForScope(latestEntry.scope)
            ) {
              return [undefined, latest] as const;
            }
            const updated = new Map(latest);
            updated.set(key, {
              ...latestEntry,
              idleFiber,
              ...(options?.providerActivity === true ? { pinnedSinceMs: null } : {}),
            });
            return [latestEntry.idleFiber, updated] as const;
          });
          if (previous === undefined) return;
          yield* cancelIdleFiber(previous);
          yield* checkWhenIdle(
            entry.runtime,
            releaseIfStillIdle({ providerSessionId, idleFiber, onlyIfRuntime: entry.runtime }),
            undefined,
            entry.requestIdleRelease,
          );
        }).pipe(Effect.forkIn(layerScope, { startImmediately: true }));
      });

      const scheduleIdleRelease = (providerSessionId: ProviderSessionId) =>
        withActivityError(providerSessionId, scheduleIdleReleaseInternal(providerSessionId));

      const touchActivity = (
        providerSessionId: ProviderSessionId,
        options?: {
          readonly providerActivity?: boolean;
          readonly onlyIfRuntime?: ProviderAdapterSessionRuntime;
        },
      ) =>
        withActivityError(
          providerSessionId,
          scheduleIdleReleaseInternal(providerSessionId, options),
        );

      const attachThread = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) =>
        withActivityError(
          input.providerSessionId,
          Ref.modify(sessions, (current) => {
            const entry = current.get(sessionKey(input.providerSessionId));
            if (
              entry === undefined ||
              entry.attachedThreadIds.has(input.threadId) ||
              retirements.retiredWriter(entry.runtime, input.threadId) ||
              retirements.blocks({ ...input, source: entry.runtime })
            ) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            // Clearing the idle fiber keeps a pending idle release from removing the session
            // while the attach yields; ensureThreadAttached schedules a fresh one when done.
            updated.set(sessionKey(input.providerSessionId), {
              ...entry,
              attachedThreadIds: new Set([...entry.attachedThreadIds, input.threadId]),
              idleFiber: null,
            });
            writerPresence.attach(entry.runtime, input.threadId);
            return [{ runtime: entry.runtime, idleFiber: entry.idleFiber }, updated] as const;
          }),
        );

      const removeThreadAttachment = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.runtime !== input.runtime ||
            !entry.attachedThreadIds.has(input.threadId)
          ) {
            return current;
          }
          const attachedThreadIds = new Set(entry.attachedThreadIds);
          attachedThreadIds.delete(input.threadId);
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
          linkedEnvironmentsByThread.delete(input.threadId);
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            attachedThreadIds,
            loadedProviderThreadKeyByThread,
            linkedEnvironmentsByThread,
          });
          return updated;
        });

      const isProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
      }) =>
        Ref.get(sessions).pipe(
          Effect.map(
            (current) =>
              current
                .get(sessionKey(input.providerSessionId))
                ?.loadedProviderThreadKeyByThread.get(input.threadId) === input.providerThreadKey,
          ),
        );

      const forgetProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry?.runtime !== input.runtime ||
            !entry.loadedProviderThreadKeyByThread.has(input.threadId)
          ) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
        });

      /** Pass the setting read before a native load; cache hits keep the earlier record. */
      const markProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
        readonly onlyIfRuntime?: ProviderAdapterSessionRuntime;
        readonly linkedEnvironments: boolean | null | undefined;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            (input.onlyIfRuntime !== undefined && entry.runtime !== input.onlyIfRuntime)
          ) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.set(input.threadId, input.providerThreadKey);
          const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
          if (
            input.linkedEnvironments !== undefined &&
            !linkedEnvironmentsByThread.has(input.threadId)
          ) {
            linkedEnvironmentsByThread.set(input.threadId, input.linkedEnvironments);
          }
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            loadedProviderThreadKeyByThread,
            linkedEnvironmentsByThread,
          });
          return updated;
        });

      const ensureThreadAttached = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerInstanceId: ProviderInstanceId;
        readonly onlyIfRuntime?: ProviderAdapterSessionRuntime;
      }) =>
        Effect.suspend(() => {
          let attachedTo: ProviderAdapter.ProviderAdapterSessionRuntime | undefined;
          let preparedForCleanup: PreparedMcpCredential | undefined;
          let reservationDropped = false;
          let idleFiberCleared = false;
          const dropReservation = () => {
            if (!reservationDropped && preparedForCleanup?.mcpCredentialId !== undefined) {
              reservationDropped = true;
              dropMcpCredentialReservation(input.threadId, preparedForCleanup.mcpCredentialId);
            }
          };
          // Lock attach through rollback so concurrent attaches cannot observe an attachment about to be undone.
          const attach = Effect.gen(function* () {
            const current = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            yield* assertRetirementClear({
              ...input,
              instanceId: input.providerInstanceId,
              source: current?.runtime,
            });
            if (current !== undefined && retirements.retiredWriter(current.runtime, input.threadId))
              return yield* new ProviderSessionOpenError({
                instanceId: input.providerInstanceId,
                providerSessionId: input.providerSessionId,
                cause: "The transferred writer cannot be reused.",
              });
            const capturedEntry = (yield* Ref.get(sessions)).get(
              sessionKey(input.providerSessionId),
            );
            if (
              capturedEntry === undefined ||
              (input.onlyIfRuntime !== undefined && capturedEntry.runtime !== input.onlyIfRuntime)
            )
              return yield* new ProviderSessionLookupError({
                providerSessionId: input.providerSessionId,
                cause: "The original attachment runtime is no longer live.",
              });
            const attached = yield* attachThread(input).pipe(
              // Record without interruption so cleanup undoes only this call's attachment.
              Effect.tap((result) =>
                Effect.sync(() => {
                  attachedTo = result?.runtime;
                  idleFiberCleared = result?.idleFiber != null;
                }),
              ),
              Effect.uninterruptible,
            );
            const afterAttach = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            if (
              afterAttach?.runtime !== capturedEntry.runtime ||
              !afterAttach.attachedThreadIds.has(input.threadId) ||
              retirements.retiredWriter(capturedEntry.runtime, input.threadId)
            )
              return yield* new ProviderSessionLookupError({
                providerSessionId: input.providerSessionId,
                cause: "The original attachment was fenced during admission.",
              });
            if (attached !== undefined) {
              yield* cancelIdleFiber(attached.idleFiber);
              const prepared = yield* prepareMcpSession(input.threadId, input.providerInstanceId);
              preparedForCleanup = prepared;
              if (prepared.mcpCredentialId !== undefined) {
                const mcpCredentialId = prepared.mcpCredentialId;
                const recorded = yield* Ref.modify(sessions, (current) => {
                  const key = sessionKey(input.providerSessionId);
                  const entry = current.get(key);
                  if (
                    entry?.runtime !== capturedEntry.runtime ||
                    !entry.attachedThreadIds.has(input.threadId)
                  )
                    return [false, current] as const;
                  const mcpCredentialIdByThread = new Map(entry.mcpCredentialIdByThread);
                  mcpCredentialIdByThread.set(input.threadId, mcpCredentialId);
                  const updated = new Map(current);
                  updated.set(key, { ...entry, mcpCredentialIdByThread });
                  return [true, updated] as const;
                });
                // Detached while preparing: its detach found no credential to end, so this does.
                if (!recorded && Option.isSome(mcpGateway)) {
                  yield* mcpGateway.value.revokeCredential(mcpCredentialId);
                }
              }
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              if (entry !== undefined) {
                yield* withActivityError(
                  input.providerSessionId,
                  writeProviderSessionEvents({
                    runtime: entry.runtime,
                    threadIds: [input.threadId],
                    type: "provider-session.attached",
                    payload: entry.runtime.providerSession,
                  }),
                );
              }
            }
          }).pipe(
            Effect.onError(() =>
              attachedTo === undefined
                ? Effect.void
                : removeThreadAttachment({ ...input, runtime: attachedTo }).pipe(
                    Effect.andThen(
                      Effect.suspend(() => {
                        dropReservation();
                        if (preparedForCleanup === undefined) return Effect.void;
                        const { issued, mcpCredentialId } = preparedForCleanup;
                        const attachedRuntime = attachedTo;
                        return Ref.get(sessions).pipe(
                          Effect.flatMap((current) => {
                            const heldElsewhere =
                              (mcpCredentialId !== undefined &&
                                isMcpCredentialReserved(input.threadId, mcpCredentialId)) ||
                              Array.from(current.values()).some(
                                (other) =>
                                  other.runtime !== attachedRuntime &&
                                  (other.attachedThreadIds.has(input.threadId) ||
                                    (mcpCredentialId !== undefined &&
                                      other.mcpCredentialIdByThread.get(input.threadId) ===
                                        mcpCredentialId)),
                              );
                            if (heldElsewhere) return Effect.void;
                            if (issued) return clearMcpSession(input.threadId, mcpCredentialId);
                            // A reused credential stays for the processes holding it, but the
                            // gateway route this attempt restored ends: the provider kept running
                            // could otherwise reach upstream servers for a thread it no longer has.
                            return mcpCredentialId !== undefined && Option.isSome(mcpGateway)
                              ? mcpGateway.value.revokeCredential(mcpCredentialId)
                              : Effect.void;
                          }),
                        );
                      }),
                    ),
                  ),
            ),
            Effect.ensuring(
              Effect.suspend(() =>
                idleFiberCleared
                  ? scheduleIdleRelease(input.providerSessionId).pipe(Effect.ignore)
                  : Effect.void,
              ),
            ),
          );
          return threadAttachment
            .withLock(threadAttachmentKey(input), attach)
            .pipe(Effect.ensuring(Effect.sync(dropReservation)));
        });

      // Marks only the entry this runtime belongs to: a released or replaced session must not
      // gain a busy turn that never ends. Succeeds with whether the turn was marked.
      const markBusy = (
        providerSessionId: ProviderSessionId,
        turnKey: string,
        runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const marked = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || entry.runtime !== runtime) {
                return [undefined, current] as const;
              }
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns: new Set(entry.busyTurns).add(turnKey),
                idleFiber: null,
                pinnedSinceMs: null,
              });
              return [{ idleFiber: entry.idleFiber }, updated] as const;
            });
            if (marked === undefined) return false;
            yield* cancelIdleFiber(marked.idleFiber);
            yield* observeResidency("mark_busy");
            return true;
          }),
        );

      const markIdle = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        runOrdinal: number,
        onlyIfRuntime: ProviderAdapterSessionRuntime,
        activityKey?: string,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const matched = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry?.runtime !== onlyIfRuntime) {
                return [false, current] as const;
              }
              const busyTurns = new Set(entry.busyTurns);
              busyTurns.delete(activityKey ?? busyTurnKey(providerThreadId, runOrdinal));
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns,
              });
              return [true, updated] as const;
            });
            if (!matched) return;
            yield* scheduleIdleReleaseInternal(providerSessionId, { onlyIfRuntime });
            yield* scheduleThreadUnload(providerSessionId, providerThreadId, onlyIfRuntime);
            yield* observeResidency("mark_idle");
          }),
        );

      const hasBusyTurn = (entry: LiveSessionEntry, providerThreadId: ProviderThreadId) => {
        const prefix = busyTurnPrefix(providerThreadId);
        for (const turnKey of entry.busyTurns) {
          if (turnKey.startsWith(prefix)) return true;
        }
        return false;
      };

      const updateIdleThreadUnload = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        update: (current: IdleThreadUnload | undefined) => IdleThreadUnload | undefined,
        onlyIfRuntime: ProviderAdapterSessionRuntime,
      ) =>
        Ref.modify(sessions, (current) => {
          const key = sessionKey(providerSessionId);
          const entry = current.get(key);
          if (entry?.runtime !== onlyIfRuntime) return [undefined, current] as const;
          const previous = entry.idleThreadUnloads.get(providerThreadId);
          const next = update(previous);
          const idleThreadUnloads = new Map(entry.idleThreadUnloads);
          if (next === undefined) idleThreadUnloads.delete(providerThreadId);
          else idleThreadUnloads.set(providerThreadId, next);
          const updated = new Map(current);
          updated.set(key, { ...entry, idleThreadUnloads });
          return [previous, updated] as const;
        });

      const detachIdleUnloads = (entry: LiveSessionEntry, threadId: ThreadId) => {
        const idleThreadUnloads = new Map(entry.idleThreadUnloads);
        const idleUnloadFibers: Array<Fiber.Fiber<void, never>> = [];
        for (const [providerThreadId, pending] of entry.idleThreadUnloads) {
          if (pending.threadId !== threadId) continue;
          idleThreadUnloads.delete(providerThreadId);
          if (pending.fiber !== null) idleUnloadFibers.push(pending.fiber);
        }
        return { idleThreadUnloads, idleUnloadFibers };
      };

      // Never repeats, so a timer of an earlier load cannot unload a later one.
      let unloadGeneration = 0;

      /**
       * Called before the thread is resumed or given a turn, so an unload
       * cannot land between a resume that found the thread loaded and the turn
       * that relies on it.
       */
      const holdThreadLoaded = Effect.fn("ProviderSessionManager.holdThreadLoaded")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly onlyIfRuntime: ProviderAdapterSessionRuntime;
        }) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
          if (
            entry?.runtime !== input.onlyIfRuntime ||
            !entry.supportsMultipleProviderThreads ||
            entry.exposedRuntime.unloadThread === undefined ||
            input.providerThread.nativeThreadRef === null
          ) {
            return;
          }
          const previous = yield* updateIdleThreadUnload(
            input.providerSessionId,
            input.providerThread.id,
            () => ({
              threadId: input.threadId,
              providerThread: input.providerThread,
              generation: ++unloadGeneration,
              fiber: null,
            }),
            input.onlyIfRuntime,
          );
          yield* cancelIdleFiber(previous?.fiber ?? null);
        },
      );

      const scheduleThreadUnload = Effect.fn("ProviderSessionManager.scheduleThreadUnload")(
        function* (
          providerSessionId: ProviderSessionId,
          providerThreadId: ProviderThreadId,
          onlyIfRuntime: ProviderAdapterSessionRuntime,
        ) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
          if (entry?.runtime !== onlyIfRuntime || hasBusyTurn(entry, providerThreadId)) return;
          const pending = entry.idleThreadUnloads.get(providerThreadId);
          if (pending === undefined) return;
          const generation = ++unloadGeneration;
          const fiber = yield* checkWhenIdle(
            entry.runtime,
            unloadIdleThread({
              providerSessionId,
              threadId: pending.threadId,
              providerThreadId,
              generation,
              onlyIfRuntime,
            }),
            providerThreadId,
          ).pipe(Effect.forkIn(layerScope));
          const previous = yield* updateIdleThreadUnload(
            providerSessionId,
            providerThreadId,
            (current) =>
              current?.generation === pending.generation
                ? { ...current, generation, fiber }
                : current,
            onlyIfRuntime,
          );
          yield* cancelIdleFiber(
            previous?.generation === pending.generation ? previous.fiber : fiber,
          );
        },
      );

      // Provider clients list a delegated child as an ordinary conversation, so a
      // terminal one is archived once its delivery is settled or disposed.
      const delegatedChildArchive = Effect.fn("ProviderSessionManager.delegatedChildArchive")(
        function* (threadId: ThreadId) {
          const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
            runStatuses: [],
            includeLatestRun: true,
          });
          // The task record of a child from a linked environment is there, and its result is read
          // from the projection here, so only its own work decides.
          if (thread.delegatedFrom != null) {
            const status = runs.at(-1)?.status;
            return status === undefined ||
              (status !== "queued" && !WORKING_RUN_STATUSES.includes(status))
              ? "ready"
              : undefined;
          }
          // Follow-up tasks name their run; the initial task is the node the child forked from.
          const taskId =
            runs.at(-1)?.delegatedTaskId ??
            (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
          const parentThreadId = thread.lineage.parentThreadId;
          if (parentThreadId === null || taskId === undefined) return undefined;
          const task = (yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
            subagentIds: [taskId],
          })).subagents[0];
          if (
            task?.origin !== "app_owned" ||
            task.childThreadId !== threadId ||
            (task.status !== "completed" &&
              task.status !== "failed" &&
              task.status !== "cancelled" &&
              task.status !== "interrupted")
          ) {
            return undefined;
          }
          const delivery = task.completionDelivery?.state;
          if (delivery === "pending" || delivery === "claimed") return "awaiting_delivery";
          return delivery === "delivered" || delivery === "acknowledged" || delivery === "disposed"
            ? "ready"
            : undefined;
        },
        (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
      );

      // The projection includes native children owned by other app threads;
      // lock each owner so an attached child stays loaded and later attaches wait.
      const unloadUnattachedProviderThreads = Effect.fn(
        "ProviderSessionManager.unloadUnattachedProviderThreads",
      )(function* (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
        readonly unloadThread: ProviderAdapter.ProviderAdapterSessionRuntime["unloadThread"];
        readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
        /** Unloading kills background terminals, so a handoff keeps a busy child loaded. */
        readonly keepWithPendingWork: boolean;
      }) {
        const unloadThread = input.unloadThread;
        if (unloadThread === undefined) return;
        const key = sessionKey(input.providerSessionId);
        for (const providerThread of input.providerThreads) {
          if (providerThread.nativeThreadRef === null) continue;
          const ownerThreadId = providerThread.appThreadId ?? input.threadId;
          yield* threadAttachment.withLock(
            threadAttachmentKey({
              providerSessionId: input.providerSessionId,
              threadId: ownerThreadId,
            }),
            Effect.gen(function* () {
              const entry = (yield* Ref.get(sessions)).get(key);
              if (entry?.runtime !== input.runtime || entry.attachedThreadIds.has(ownerThreadId)) {
                return;
              }
              if (
                input.keepWithPendingWork &&
                (providerThread.ownerNodeId !== null || ownerThreadId !== input.threadId) &&
                entry.runtime.hasPendingBackgroundWorkForThread !== undefined &&
                (yield* entry.runtime
                  .hasPendingBackgroundWorkForThread(providerThread)
                  .pipe(Effect.orElseSucceed(() => true)))
              ) {
                return;
              }
              // An unattached child has no idle unload of its own, so archive a delivered one here.
              const archive = (yield* delegatedChildArchive(ownerThreadId)) === "ready";
              // Every parent detach walks every child it ever had; an archived one is done.
              if (archive && entry.runtime.isThreadArchived?.(providerThread) === true) return;
              const unload = (archiveThread: boolean) =>
                unloadThread({ providerThread, archive: archiveThread }).pipe(
                  Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                );
              yield* unload(archive).pipe(
                Effect.catch((cause) =>
                  archive
                    ? Effect.logWarning("orchestration-v2.driver-session.detach-archive-failed", {
                        providerSessionId: input.providerSessionId,
                        threadId: ownerThreadId,
                        providerThreadId: providerThread.id,
                        cause,
                      }).pipe(Effect.andThen(unload(false)))
                    : Effect.fail(cause),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.detach-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: ownerThreadId,
                    providerThreadId: providerThread.id,
                    cause,
                  }),
                ),
              );
            }),
          );
        }
      });

      const unloadIdleThread = Effect.fn("ProviderSessionManager.unloadIdleThread")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThreadId: ProviderThreadId;
          readonly generation: number;
          /** Session release unloads only the threads it would archive, and never waits. */
          readonly archiveOnly?: boolean;
          readonly onlyIfRuntime?: ProviderAdapterSessionRuntime;
          /** A caller that holds up a turn checks once instead of waiting out Work mode retention. */
          readonly once?: boolean;
        }): Effect.fn.Return<void | "retry"> {
          const outcome = yield* threadAttachment.withLock(
            threadAttachmentKey(input),
            Effect.gen(function* () {
              const key = sessionKey(input.providerSessionId);
              const entry = (yield* Ref.get(sessions)).get(key);
              const pending = entry?.idleThreadUnloads.get(input.providerThreadId);
              const unloadThread = entry?.exposedRuntime.unloadThread;
              if (
                entry === undefined ||
                (input.onlyIfRuntime !== undefined && entry.runtime !== input.onlyIfRuntime) ||
                pending === undefined ||
                pending.generation !== input.generation ||
                unloadThread === undefined ||
                !entry.attachedThreadIds.has(input.threadId) ||
                hasBusyTurn(entry, pending.providerThread.id)
              ) {
                return "skipped" as const;
              }
              // Unloading kills background terminals; keep threads with pending work or a dev server loaded.
              const hasPendingWork =
                entry.runtime.hasPendingBackgroundWorkForThread === undefined
                  ? false
                  : yield* entry.runtime
                      .hasPendingBackgroundWorkForThread(pending.providerThread)
                      .pipe(Effect.catchCause(() => Effect.succeed(false)));
              if (
                yield* retainThreadForWorkMode(
                  input.threadId,
                  input.providerSessionId,
                  entry.runtime.instanceId,
                )
              )
                return { retryAfterMs: WorkModeRetention.WORK_MODE_RETENTION_RECHECK_MS };
              if (
                hasPendingWork ||
                (input.archiveOnly !== true &&
                  (yield* hasListeningAgentServerFor(
                    new Set([input.threadId]),
                    input.providerSessionId,
                    entry.runtime.listenerLoadId?.(pending.providerThread),
                  )))
              ) {
                return "retry" as const;
              }
              const child = yield* delegatedChildArchive(input.threadId);
              // Unloading now would miss the archive once the parent takes the result.
              if (child === "awaiting_delivery") {
                return "retry" as const;
              }
              const archive = child === "ready";
              if (input.archiveOnly === true && !archive) return "skipped" as const;
              // null when skipped, otherwise whether this native thread is the app thread's loaded one.
              const unloadsLoadedThread = yield* Ref.modify(
                sessions,
                (current): readonly [boolean | null, Map<string, LiveSessionEntry>] => {
                  const latest = current.get(key);
                  if (
                    latest?.runtime !== entry.runtime ||
                    latest.idleThreadUnloads.get(input.providerThreadId)?.generation !==
                      input.generation
                  ) {
                    return [null, current];
                  }
                  const idleThreadUnloads = new Map(latest.idleThreadUnloads);
                  idleThreadUnloads.delete(input.providerThreadId);
                  // A native thread a fresh session replaced is not what the app thread has loaded.
                  const isCurrent = isLoadKeyFor(
                    latest.loadedProviderThreadKeyByThread.get(input.threadId),
                    pending.providerThread,
                  );
                  const loadedProviderThreadKeyByThread = new Map(
                    latest.loadedProviderThreadKeyByThread,
                  );
                  if (isCurrent) loadedProviderThreadKeyByThread.delete(input.threadId);
                  const updated = new Map(current);
                  updated.set(key, {
                    ...latest,
                    loadedProviderThreadKeyByThread,
                    idleThreadUnloads,
                  });
                  return [isCurrent, updated];
                },
              );
              if (unloadsLoadedThread === null) return "skipped" as const;
              const generation = pending.providerThread.runtimeIdentity?.runtimeGeneration;
              const binding =
                generation === undefined
                  ? undefined
                  : runtimeBinding(pending.providerThread, generation);
              const unload = (archiveThread: boolean) =>
                unloadThread({
                  providerThread: pending.providerThread,
                  archive: archiveThread,
                }).pipe(Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS));
              yield* unload(archive).pipe(
                // A failed or timed-out archive may have left the thread loaded.
                Effect.catch((cause) =>
                  archive
                    ? Effect.logWarning("orchestration-v2.driver-session.idle-archive-failed", {
                        providerSessionId: input.providerSessionId,
                        threadId: input.threadId,
                        providerThreadId: pending.providerThread.id,
                        cause,
                      }).pipe(Effect.andThen(unload(false)))
                    : Effect.fail(cause),
                ),
                Effect.andThen(() =>
                  Ref.modify(sessions, (current) => {
                    const latest = current.get(key);
                    if (latest?.runtime !== entry.runtime || !unloadsLoadedThread) {
                      return [false, current] as const;
                    }
                    const linkedEnvironmentsByThread = new Map(latest.linkedEnvironmentsByThread);
                    linkedEnvironmentsByThread.delete(input.threadId);
                    // Session updates go to every attached thread, so a shared process that kept
                    // its finished threads attached wrote each update once per thread ever run.
                    // Keep the exact Codex writer attached while it can still prove retirement.
                    const retainsWriter =
                      binding !== undefined &&
                      (latest.runtime as Partial<AccountTransfer.WriterRetirementRuntime>)[
                        AccountTransfer.CanCaptureWriterRetirement
                      ]?.(binding) === true;
                    const detach =
                      latest.supportsMultipleProviderThreads &&
                      !retainsWriter &&
                      !latest.loadedProviderThreadKeyByThread.has(input.threadId) &&
                      ![...latest.idleThreadUnloads.values()].some(
                        (other) => other.threadId === input.threadId,
                      );
                    const attachedThreadIds = new Set(latest.attachedThreadIds);
                    if (detach) attachedThreadIds.delete(input.threadId);
                    if (detach) latest.internetAddressByThread.delete(input.threadId);
                    return [
                      detach,
                      new Map(current).set(key, {
                        ...latest,
                        attachedThreadIds,
                        linkedEnvironmentsByThread,
                        ...(detach ? { lastDetachedThreadId: input.threadId } : {}),
                      }),
                    ] as const;
                  }),
                ),
                Effect.flatMap((detached) =>
                  detached
                    ? writeIdleDetachEvent({
                        runtime: entry.runtime,
                        threadId: input.threadId,
                      })
                    : Effect.void,
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.idle-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                    providerThreadId: pending.providerThread.id,
                    cause,
                  }),
                ),
              );
              return "unloaded" as const;
            }),
          );
          // Native subagent threads hold their own MCP servers until unloaded; outside the
          // lock because each child's owner lock is taken in turn.
          if (outcome === "unloaded" && input.archiveOnly !== true) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            const projection = yield* Effect.option(
              projectionStore.getThreadRecords(input.threadId, ["providerThreads"]),
            );
            if (entry?.supportsMultipleProviderThreads === true && Option.isSome(projection)) {
              yield* unloadUnattachedProviderThreads({
                providerSessionId: input.providerSessionId,
                threadId: input.threadId,
                runtime: entry.runtime,
                unloadThread: entry.exposedRuntime.unloadThread,
                providerThreads: projection.value.providerThreads.filter(
                  (providerThread) =>
                    providerThread.providerSessionId === input.providerSessionId &&
                    (providerThread.appThreadId ?? input.threadId) !== input.threadId,
                ),
                keepWithPendingWork: true,
              });
            }
          }
          if (outcome === "retry") return "retry";
          // Jones: Work mode retention rechecks on its own cadence. Wait outside the lock so the
          // next attach is not blocked.
          if (typeof outcome === "object" && input.archiveOnly !== true && input.once !== true) {
            yield* Effect.sleep(Duration.millis(outcome.retryAfterMs));
            return yield* unloadIdleThread(input);
          }
        },
      );

      /** A shared runtime reloads only this idle thread so the others keep their processes. */
      const unloadForLinkedEnvironments = Effect.fn(
        "ProviderSessionManager.unloadForLinkedEnvironments",
      )(function* (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThread: OrchestrationV2ProviderThread;
      }) {
        const key = sessionKey(input.providerSessionId);
        const entry = (yield* Ref.get(sessions)).get(key);
        const loadedWith = entry?.linkedEnvironmentsByThread.get(input.threadId);
        const unloadThread = entry?.runtime.unloadThread;
        if (
          entry === undefined ||
          !entry.supportsMultipleProviderThreads ||
          unloadThread === undefined ||
          loadedWith === undefined ||
          input.providerThread.nativeThreadRef === null
        ) {
          return;
        }
        const linkedEnvironments = yield* readLinkedEnvironments;
        if (typeof linkedEnvironments !== "boolean" || linkedEnvironments === loadedWith) return;
        yield* threadAttachment.withLock(
          threadAttachmentKey(input),
          Effect.gen(function* () {
            if (hasBusyTurn(entry, input.providerThread.id)) return;
            // Unloading ends the thread's background work; a failed probe keeps it loaded too.
            const hasPendingWork =
              entry.runtime.hasPendingBackgroundWorkForThread === undefined
                ? false
                : yield* entry.runtime
                    .hasPendingBackgroundWorkForThread(input.providerThread, {
                      includeSubagents: true,
                    })
                    .pipe(Effect.catchCause(() => Effect.succeed(true)));
            if (hasPendingWork) return;
            // Forget the load first so a timed-out unload still resumes natively next turn.
            const unloading = yield* Ref.modify(sessions, (current) => {
              const latest = current.get(key);
              if (
                latest?.runtime !== entry.runtime ||
                latest.linkedEnvironmentsByThread.get(input.threadId) !== loadedWith ||
                hasBusyTurn(latest, input.providerThread.id)
              ) {
                return [false, current] as const;
              }
              const loadedProviderThreadKeyByThread = new Map(
                latest.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              return [
                true,
                new Map(current).set(key, { ...latest, loadedProviderThreadKeyByThread }),
              ] as const;
            });
            if (!unloading) return;
            yield* unloadThread({ providerThread: input.providerThread }).pipe(
              Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
              Effect.tap(() =>
                Ref.update(sessions, (current) => {
                  const latest = current.get(key);
                  if (latest?.runtime !== entry.runtime) return current;
                  const linkedEnvironmentsByThread = new Map(latest.linkedEnvironmentsByThread);
                  linkedEnvironmentsByThread.delete(input.threadId);
                  return new Map(current).set(key, { ...latest, linkedEnvironmentsByThread });
                }),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.links-unload-failed", {
                  providerSessionId: input.providerSessionId,
                  threadId: input.threadId,
                  cause,
                }),
              ),
            );
          }),
        );
      });

      /** An exclusive runtime configures MCP at open, so it reopens once nothing would be lost. */
      const releaseForLinkedEnvironments = Effect.fn(
        "ProviderSessionManager.releaseForLinkedEnvironments",
      )(function* (entry: LiveSessionEntry) {
        if (
          entry.supportsMultipleProviderThreads ||
          entry.runtime.canResumeAfterRestart === false ||
          entry.openedWithLinkedEnvironments === undefined ||
          entry.busyTurns.size > 0
        ) {
          return;
        }
        const linkedEnvironments = yield* readLinkedEnvironments;
        if (
          typeof linkedEnvironments !== "boolean" ||
          linkedEnvironments === entry.openedWithLinkedEnvironments
        ) {
          return;
        }
        const providerSessionId = entry.runtime.providerSessionId;
        // Any activity during these reads reschedules the idle fiber and keeps the runtime.
        const idleFiber = entry.idleFiber;
        if (idleFiber === null) return;
        const hasPendingWork =
          entry.runtime.hasPendingBackgroundWork === undefined
            ? false
            : yield* entry.runtime.hasPendingBackgroundWork.pipe(
                Effect.catchCause(() => Effect.succeed(true)),
              );
        if (hasPendingWork) return;
        // Checked under the request permit so a runless request mid-persist is not cancelled.
        const hasUnfinishedRecords = Effect.forEach(entry.attachedThreadIds, (threadId) =>
          projectionStore.getThreadRecords(threadId, ["runtimeRequests", "providerThreads"], {
            runtimeRequestStatuses: ["pending"],
          }),
        ).pipe(
          Effect.map((projections) =>
            projections.some(
              (projection) =>
                projection.runtimeRequests.some(
                  (request) =>
                    request.responseCapability.type === "live" &&
                    request.responseCapability.providerSessionId === providerSessionId,
                ) ||
                projection.providerThreads.some(
                  (providerThread) =>
                    providerThread.providerSessionId === providerSessionId &&
                    (providerThread.pendingBackgroundTasks ?? []).length > 0,
                ),
            ),
          ),
          Effect.orElseSucceed(() => true),
        );
        yield* releaseEntry({
          providerSessionId,
          reason: "idle_timeout",
          detail: "Linked environments changed; reopening the provider session.",
          onlyIfIdleFiber: idleFiber,
          keepIf: hasUnfinishedRecords,
        }).pipe(logReleaseFailure(providerSessionId));
      });

      const observeActivity = (
        providerSessionId: ProviderSessionId,
        activity: Effect.Effect<void, ProviderSessionActivityError>,
      ) =>
        activity.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
              providerSessionId,
              cause,
            }),
          ),
        );

      // The pump and each subscriber filter every event. Origin failures already carry a span.
      const validateProviderEvent = Effect.fnUntraced(
        function* (
          runtime: ProviderAdapterSessionRuntime,
          event: ProviderAdapter.ProviderAdapterEvent,
        ) {
          const current = (yield* Ref.get(sessions)).get(sessionKey(runtime.providerSessionId));
          if (!drainingRuntimes.has(runtime) && current?.runtime !== runtime) return false;
          yield* ProviderEventOrigin.revalidateProviderEventOrigin(event, runtime);
          const latest = (yield* Ref.get(sessions)).get(sessionKey(runtime.providerSessionId));
          return drainingRuntimes.has(runtime) || latest?.runtime === runtime;
        },
        Effect.catchCause(() => Effect.succeed(false)),
      );

      const makeEventSubscription = Effect.fn("ProviderSessionManager.makeEventSubscription")(
        (
          runtime: ProviderAdapterSessionRuntime,
          subscribers: Ref.Ref<ReadonlyMap<number, ProviderSessionEventSubscriber>>,
          accept?: ProviderSessionEventSubscriber["accept"],
        ): Effect.Effect<ProviderAdapter.ProviderAdapterEventSubscription> =>
          Effect.gen(function* () {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(runtime.providerSessionId));
            if (entry?.runtime !== runtime)
              return {
                events: Stream.fail(
                  new ProviderAdapter.ProviderAdapterEventStreamError({
                    driver: runtime.driver,
                    providerSessionId: runtime.providerSessionId,
                    raisedByT3: true,
                    cause: "The captured provider runtime is no longer live.",
                  }),
                ),
                close: Effect.void,
              };
            return yield* entry.requestEventPermit.withPermits(1)(
              Effect.gen(function* () {
                const current = (yield* Ref.get(sessions)).get(
                  sessionKey(runtime.providerSessionId),
                );
                if (current?.runtime !== runtime)
                  return {
                    events: Stream.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver: runtime.driver,
                        providerSessionId: runtime.providerSessionId,
                        raisedByT3: true,
                        cause: "The captured provider runtime was released before subscription.",
                      }),
                    ),
                    close: Effect.void,
                  };
                const queue = yield* Queue.unbounded<ProviderSessionEventSignal, Cause.Done>();
                const settled = yield* Deferred.make<void>();
                const subscriberId = yield* Ref.getAndUpdate(
                  nextSubscriberId,
                  (value) => value + 1,
                );
                yield* Ref.update(subscribers, (current) =>
                  new Map(current).set(subscriberId, { queue, settled, accept }),
                );
                const close = Ref.update(subscribers, (current) => {
                  const next = new Map(current);
                  next.delete(subscriberId);
                  return next;
                }).pipe(
                  Effect.andThen(Queue.clear(queue)),
                  Effect.andThen(Queue.end(queue)),
                  Effect.asVoid,
                  Effect.ensuring(Deferred.succeed(settled, undefined)),
                  Effect.andThen(
                    Effect.suspend(() => {
                      const cleanup = subscriberReleaseCleanup.get(queue);
                      subscriberReleaseCleanup.delete(queue);
                      return cleanup === undefined
                        ? Effect.void
                        : FiberSet.run(releaseCleanups, cleanup);
                    }),
                  ),
                );
                const events = Stream.fromQueue(queue).pipe(
                  Stream.mapEffect((signal) =>
                    signal.type === "event"
                      ? Effect.succeed(signal.event)
                      : Effect.failCause(signal.cause),
                  ),
                  Stream.filterEffect((event) => validateProviderEvent(runtime, event)),
                  Stream.ensuring(close),
                );
                return {
                  events,
                  close,
                } satisfies ProviderAdapter.ProviderAdapterEventSubscription;
              }),
            );
          }),
      );

      // Jones: a lifecycle-managed workspace resumes its original native transition
      // before provider use; with lifecycle configured the resume runs inside one
      // issued provider-session operation whose check revalidates the caller.
      const beforeSessionUse = Effect.fn("ProviderSessionManager.beforeWorkspaceUse")(function* <C>(
        threadId: ThreadId,
        providerSessionId: ProviderSessionId,
        check: Effect.Effect<unknown, C>,
        cwd?: string | null,
      ) {
        // Conversation bindings have no checkout lifecycle row, so their exact
        // assignment still needs this recheck when checkout admission selects out.
        const conversation =
          Option.isSome(conversationPolicy) &&
          (conversationPolicy.value.ownsPath(cwd ?? null) ||
            (yield* conversationPolicy.value.lookup(threadId))?.state === "conversation");
        if (conversation) yield* check;
        if (Option.isNone(yield* Effect.serviceOption(WorkspaceLifecycleService))) {
          yield* WorkspaceLifecycle.beforeUse({ threadId, boundary: "resume" });
          if (conversation) yield* check;
          return;
        }
        const invocation = yield* idAllocator.allocate.event({ threadId, providerSessionId });
        yield* withOperation(
          {
            id: `provider-session:${providerSessionId}:${invocation}`,
            kind: "provider-session",
            threadId,
            boundaries: ["resume"],
            check: check.pipe(Effect.asVoid),
          },
          WorkspaceLifecycle.inheritOriginalTransition(
            `provider-session:${invocation}`,
            { threadId, providerSessionId },
            WorkspaceLifecycle.beforeUse({ threadId, boundary: "resume" }),
          ),
        );
        if (conversation) yield* check;
      });

      const withSessionInvocation = Effect.fn("ProviderSessionManager.withWorkspaceInvocation")(
        function* <A, E, R, C>(
          threadId: ThreadId,
          providerSessionId: ProviderSessionId,
          effect: Effect.Effect<A, E, R>,
          allocationError: (cause: unknown) => C,
        ) {
          if (
            Option.isNone(yield* Effect.serviceOption(WorkspaceLifecycleService)) ||
            Option.isSome(yield* Effect.serviceOption(WorkspaceLifecycle.OriginalNativeTransition))
          )
            return yield* effect;
          const invocation = yield* idAllocator.allocate
            .event({ threadId, providerSessionId })
            .pipe(Effect.mapError(allocationError));
          return yield* WorkspaceLifecycle.withOriginalTransition(
            `provider-session:${invocation}`,
            { threadId, providerSessionId },
            effect,
          );
        },
      );

      const decorateRuntime = (
        runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
        eventSubscribers: Ref.Ref<ReadonlyMap<number, ProviderSessionEventSubscriber>>,
        preparingCompactions: LiveSessionEntry["preparingCompactions"],
        readyCompactions: LiveSessionEntry["readyCompactions"],
      ): ProviderAdapter.ProviderAdapterSessionRuntime => {
        const providerSessionId = runtime.providerSessionId;
        const withRuntimeOperation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          runtimeUseGuard.withRuntimeOperation(runtime, effect).pipe(
            Effect.mapError((cause) =>
              isRuntimeUseError(cause)
                ? new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: runtime.driver,
                    detail: "The original workspace runtime use is unavailable.",
                    cause,
                  })
                : cause,
            ),
          );
        // Jones: each native operation runs under one workspace invocation that
        // resumes (or inherits) the original native transition of its thread.
        const withRuntimeInvocation = <A, E, R>(
          threadId: ThreadId,
          effect: Effect.Effect<A, E, R>,
        ) =>
          withSessionInvocation(
            threadId,
            providerSessionId,
            withRuntimeOperation(effect),
            (cause) =>
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: runtime.driver,
                detail: "Cannot identify the native session operation.",
                cause,
              }),
          );
        const assertRuntimeAttached = Effect.fn("ProviderSessionManager.assertRuntimeAttached")(
          function* (threadId: ThreadId) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (entry?.runtime !== runtime || !entry.attachedThreadIds.has(threadId))
              return yield* new ProviderRuntimeBindingError({
                driver: runtime.driver,
                detail: "The native runtime attachment changed before workspace use.",
              });
          },
        );
        const beforeRuntimeUse = (threadId: ThreadId | null, requestedCwd?: string | null) =>
          runtimeUseGuard
            .beforeUse(runtime, threadId, requestedCwd)
            .pipe(
              Effect.andThen(
                threadId === null
                  ? Effect.void
                  : assertRuntimeAttached(threadId).pipe(
                      Effect.andThen(
                        beforeSessionUse(
                          threadId,
                          providerSessionId,
                          assertRuntimeAttached(threadId),
                          requestedCwd,
                        ),
                      ),
                    ),
              ),
            );
        const withBoundThreadInvocation = <A, E, R>(
          providerThread: OrchestrationV2ProviderThread,
          effect: Effect.Effect<A, E, R>,
          requestedCwd?: string | null,
        ) => {
          const threadId = providerThread.appThreadId;
          const guarded = runtimeUseGuard.assertBoundThread(runtime, providerThread).pipe(
            Effect.andThen(beforeRuntimeUse(threadId, requestedCwd)),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: runtime.driver,
                  detail: "Cannot validate the bound native workspace operation.",
                  cause,
                }),
            ),
            Effect.andThen(effect),
            withRuntimeOperation,
          );
          // Jones: one native transition identity covers this whole operation.
          return threadId === null
            ? guarded
            : withSessionInvocation(
                threadId,
                providerSessionId,
                guarded,
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: runtime.driver,
                    detail: "Cannot identify the native session operation.",
                    cause,
                  }),
              );
        };
        const ensureRuntimeThreadAttached = Effect.fn(
          "ProviderSessionManager.ensureRuntimeThreadAttached",
        )((threadId: ThreadId) =>
          ensureThreadAttached({
            providerSessionId,
            threadId,
            providerInstanceId: runtime.instanceId,
            onlyIfRuntime: runtime,
          }).pipe(
            Effect.catchTags({
              ProviderSessionActivityError: (error) =>
                Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
                  providerSessionId,
                  cause: Cause.fail(error),
                }),
              ProviderSessionLookupError: (cause) =>
                Effect.fail(
                  new ProviderRuntimeBindingError({
                    driver: runtime.driver,
                    detail: "The captured native runtime attachment is no longer live.",
                    cause,
                  }),
                ),
              ProviderSessionOpenError: (cause) =>
                Effect.fail(
                  new ProviderRuntimeBindingError({
                    driver: runtime.driver,
                    detail: "The captured native writer cannot be attached.",
                    cause,
                  }),
                ),
            }),
          ),
        );
        const prepareCompaction = runtime.prepareCompaction;
        const applyPreparedCompaction = runtime.applyPreparedCompaction;
        const discardPreparedCompaction = runtime.discardPreparedCompaction;
        const releaseReadyCompaction = (
          prepared: ProviderAdapter.ProviderAdapterPreparedCompaction,
        ) =>
          Ref.update(readyCompactions, (ready) => {
            const next = new Set(ready);
            next.delete(prepared.nativeThreadId);
            return next;
          });
        const subscribeEvents = (accept?: ProviderSessionEventSubscriber["accept"]) =>
          makeEventSubscription(runtime, eventSubscribers, accept);
        type NativeLoad = {
          readonly loaded: OrchestrationV2ProviderThread;
          readonly linkedEnvironments: boolean | null | undefined;
        };
        type CompletedNativeLoad = NativeLoad & { readonly complete: Effect.Effect<void> };
        const originalLoads = makeRetainedNativeLoads<
          NativeLoad,
          ProviderAdapter.ProviderAdapterError
        >(
          layerScope,
          () =>
            new ProviderAdapter.ProviderRuntimeBindingError({
              driver: runtime.driver,
              detail: "An original native load still owns unpublished or uncertain work.",
            }),
        );
        const retainedLoad = Effect.fn("ProviderSessionManager.retainedLoad")(function* (
          threadId: ThreadId,
          key: string,
          load: Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapter.ProviderAdapterError>,
          target?: OrchestrationV2ProviderThread,
          settings: OriginalThreadLoad["settings"] = {},
          forkSource?: OrchestrationV2ProviderThread,
          resumeSource?: OrchestrationV2ProviderThread,
        ) {
          yield* assertLoadAdmission;
          const recording = forkSource === undefined ? undefined : yield* CurrentForkRecording;
          if (recording !== undefined)
            key = encodeForkRecordingKey([
              key,
              recording.runId,
              recording.attemptId,
              recording.transferId,
            ]);
          const loads = originalThreadLoads.get(runtime) ?? new Map<ThreadId, OriginalThreadLoad>();
          originalThreadLoads.set(runtime, loads);
          let original = loads.get(threadId);
          if (original === undefined) {
            original = {
              target:
                target === undefined
                  ? undefined
                  : {
                      id: target.id,
                      appThreadId: target.appThreadId,
                      providerSessionId: target.providerSessionId,
                      providerInstanceId: target.providerInstanceId,
                      driver: target.driver,
                      nativeThreadId: target.nativeThreadRef?.nativeId ?? null,
                    },
              loadKey: key,
              awaitsForkRecording: forkSource !== undefined && target !== undefined,
              settings: structuredClone({
                ...(settings.modelSelection === undefined
                  ? {}
                  : { modelSelection: settings.modelSelection }),
                ...(settings.runtimePolicy === undefined
                  ? {}
                  : { runtimePolicy: settings.runtimePolicy }),
              }),
              linkedEnvironments: undefined,
              binding: undefined,
              publication: undefined,
            };
            loads.set(threadId, original);
          }
          const captured = original;
          const recover = Effect.fn("ProviderSessionManager.recoverRetainedLoad")(function* (
            cause: ProviderAdapter.ProviderAdapterError,
          ) {
            const admitted = yield* StartAdmission.CurrentRevalidation;
            if (
              admitted === undefined ||
              captured?.publication === undefined ||
              captured.target === undefined
            )
              return yield* cause;
            const revalidate = Effect.gen(function* () {
              const live = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
              if (
                live?.runtime !== runtime ||
                !live.attachedThreadIds.has(threadId) ||
                loads.get(threadId) !== captured
              )
                return yield* new ProviderRuntimeBindingError({
                  driver: runtime.driver,
                  detail: "The retained native result lost its original runtime attachment.",
                });
              yield* admitted;
            });
            yield* revalidate;
            yield* captured.publication.handle.complete;
            yield* revalidate;
            // This port reconciles the adapter's retained local publication only.
            // It never resumes a native thread or injects history.
            if (runtime.reconcileBindingPublication !== undefined) {
              const reconciled = yield* runtime.reconcileBindingPublication({
                threadId,
                providerThreadId: captured.publication.handle.binding.providerThreadId,
                nativeThreadId: captured.publication.handle.binding.nativeThreadId,
                revalidate,
              });
              const reconciledGeneration = reconciled?.runtimeIdentity?.runtimeGeneration;
              const reconciledBinding =
                reconciled === null || reconciledGeneration === undefined
                  ? undefined
                  : runtimeBinding(reconciled, reconciledGeneration);
              if (
                reconciled !== null &&
                (reconciledBinding === undefined ||
                  !equivalentBinding(captured.publication.handle.binding, reconciledBinding))
              )
                return yield* new ProviderRuntimeBindingError({
                  driver: runtime.driver,
                  detail: "The adapter reconciled another native binding.",
                });
            }
            yield* revalidate;
            const current = yield* captured.publication.readCompleted;
            if (current === null)
              return yield* new ProviderRuntimeBindingError({
                driver: runtime.driver,
                detail: "The exact original native publication has not completed.",
              });
            if (captured.linkedEnvironments === undefined)
              return yield* new ProviderRuntimeBindingError({
                driver: runtime.driver,
                detail: "The original native load settings were not captured.",
              });
            return { loaded: current, linkedEnvironments: captured.linkedEnvironments.value };
          });
          if (captured !== undefined && captured.loadKey !== key) {
            if (captured.awaitsForkRecording)
              return yield* new ProviderRuntimeBindingError({
                driver: runtime.driver,
                detail: "The retained fork belongs to a different destination or source point.",
              });
            if (captured.publication !== undefined) {
              const recovered = yield* originalLoads(
                threadId,
                captured.loadKey,
                Effect.fail(
                  new ProviderRuntimeBindingError({
                    driver: runtime.driver,
                    detail: "The original native result is unavailable.",
                  }),
                ),
                recover,
              );
              yield* markProviderThreadLoaded({
                providerSessionId,
                threadId,
                onlyIfRuntime: runtime,
                providerThreadKey: providerThreadLoadKey({
                  runtime,
                  providerThread: recovered.value.loaded,
                  ...captured.settings,
                }),
                linkedEnvironments: recovered.value.linkedEnvironments,
              });
              yield* recovered.complete;
              if (loads.get(threadId) === captured) loads.delete(threadId);
            }
            return yield* new ProviderRuntimeBindingError({
              driver: runtime.driver,
              detail:
                "The original native publication was retained; requested settings require a separate admitted load.",
            });
          }
          const result = yield* originalLoads(
            threadId,
            key,
            readLinkedEnvironments.pipe(
              Effect.flatMap((linkedEnvironments) => {
                captured.linkedEnvironments = { value: linkedEnvironments };
                return load.pipe(Effect.map((loaded) => ({ loaded, linkedEnvironments })));
              }),
            ),
            recover,
            (cause) => {
              if (
                captured.binding !== undefined ||
                captured.publication !== undefined ||
                loads.get(threadId) !== captured ||
                !(
                  (forkSource !== undefined &&
                    ProviderAdapter.isUnappliedSourceFork(cause, forkSource)) ||
                  (resumeSource !== undefined &&
                    ProviderAdapter.isUnappliedSourceResume(cause, resumeSource)) ||
                  (resumeSource === undefined &&
                    cause.driver === runtime.driver &&
                    StartAdmission.isUnappliedLoad(cause, threadId, forkSource))
                )
              )
                return false;
              loads.delete(threadId);
              return true;
            },
            (complete) => {
              captured.completeRetainedLoad = complete;
            },
          );
          const complete = result.complete.pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (loads.get(threadId) === captured) loads.delete(threadId);
              }),
            ),
          );
          return {
            ...result.value,
            complete: captured.awaitsForkRecording
              ? Effect.sync(() => recording?.retain(complete))
              : complete,
          };
        });
        const assertLoadAdmission = Effect.gen(function* () {
          const admitted = yield* StartAdmission.CurrentRevalidation;
          if (admitted === undefined)
            return yield* new ProviderRuntimeBindingError({
              driver: runtime.driver,
              detail: "The original native-load admission is unavailable.",
            });
          yield* admitted;
          const live = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
          if (live?.runtime !== runtime)
            return yield* new ProviderRuntimeBindingError({
              driver: runtime.driver,
              detail: "The original native-load runtime was replaced.",
            });
        });
        const guardTurnInput = (input: ProviderAdapter.ProviderAdapterTurnInput) => {
          const expected = input.providerThread;
          const expectedGeneration = expected.runtimeIdentity?.runtimeGeneration;
          let admittedSuccessor: ProviderRuntimeBinding | undefined;
          return {
            ...input,
            revalidateStartAdmission: Effect.gen(function* () {
              if (input.revalidateStartAdmission === undefined)
                return yield* new ProviderAdapter.ProviderRuntimeBindingError({
                  driver: runtime.driver,
                  detail: "The original start admission callback is missing.",
                });
              yield* input.revalidateStartAdmission;
              const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
              if (entry?.runtime !== runtime || !entry.attachedThreadIds.has(input.threadId))
                return yield* new ProviderAdapter.ProviderRuntimeBindingError({
                  driver: runtime.driver,
                  detail: "The captured runtime no longer owns this attachment.",
                });
              const records = yield* projectionStore.getThreadRecords(
                input.threadId,
                ["providerThreads"],
                { providerThreadIds: [expected.id] },
              );
              const current = records.providerThreads.find((row) => row.id === expected.id);
              const generation = current?.runtimeIdentity?.runtimeGeneration;
              const binding =
                current === undefined || generation === undefined
                  ? undefined
                  : runtimeBinding(current, generation);
              const publication = yield* StartAdmission.CurrentBindingPublication;
              const publishedSuccessor =
                binding !== undefined &&
                publication !== undefined &&
                publication.previousGeneration === (expectedGeneration ?? null) &&
                equivalentBinding(binding, publication.binding) &&
                (expected.nativeThreadRef === null ||
                  binding.nativeThreadId === expected.nativeThreadRef.nativeId);
              const retainedSuccessor =
                binding !== undefined &&
                admittedSuccessor !== undefined &&
                equivalentBinding(binding, admittedSuccessor);
              if (
                current?.providerSessionId !== providerSessionId ||
                current.providerInstanceId !== runtime.instanceId ||
                (!publishedSuccessor &&
                  !retainedSuccessor &&
                  (generation !== expectedGeneration ||
                    current.nativeThreadRef?.nativeId !== expected.nativeThreadRef?.nativeId))
              )
                return yield* new ProviderAdapter.ProviderRuntimeBindingError({
                  driver: runtime.driver,
                  detail: "The captured native producer binding changed.",
                });
              yield* input.revalidateStartAdmission;
              if (publishedSuccessor) admittedSuccessor = binding;
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderRuntimeBindingError({
                    driver: runtime.driver,
                    detail: "Managed dispatch admission was withdrawn.",
                    cause,
                  }),
              ),
            ),
          };
        };
        const assertControlTarget = Effect.fn("ProviderSessionManager.assertControlTarget")(
          (
            provider: OrchestrationV2ProviderThread,
            target:
              | { readonly strictProjection: true; readonly threadId?: ThreadId }
              | { readonly interruptTurnId: ProviderTurnId },
          ) =>
            Effect.gen(function* () {
              const live = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
              const strictProjection = "strictProjection" in target;
              const ownerThreadId =
                (strictProjection ? target.threadId : undefined) ?? provider.appThreadId;
              if (
                live?.runtime !== runtime ||
                provider.providerSessionId !== providerSessionId ||
                provider.providerInstanceId !== runtime.instanceId ||
                provider.driver !== runtime.driver ||
                ownerThreadId === null ||
                !live.attachedThreadIds.has(ownerThreadId)
              )
                return yield* new ProviderRuntimeBindingError({
                  driver: runtime.driver,
                  detail: "The captured control runtime attachment changed.",
                });
              if (strictProjection || provider.runtimeIdentity?.runtimeGeneration !== undefined) {
                const records = yield* projectionStore.getThreadRecords(
                  ownerThreadId,
                  ["providerThreads"],
                  { providerThreadIds: [provider.id] },
                );
                const current = records.providerThreads.find((row) => row.id === provider.id);
                const restart = yield* StartAdmission.CurrentRestartInterrupt;
                const generation = provider.runtimeIdentity?.runtimeGeneration;
                const binding =
                  generation === undefined ? undefined : runtimeBinding(provider, generation);
                const latest = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
                const loaded = latest?.loadedProviderThreadKeyByThread.get(ownerThreadId);
                const committedReplacement =
                  restart !== undefined &&
                  !strictProjection &&
                  restart.providerTurnId === target.interruptTurnId &&
                  current?.providerSessionId === restart.replacementProviderSessionId &&
                  binding !== undefined &&
                  equivalentBinding(binding, restart.binding) &&
                  loaded !== undefined &&
                  isLoadKeyFor(loaded, provider);
                if (
                  current === undefined ||
                  (current.providerSessionId !== providerSessionId && !committedReplacement) ||
                  current.providerInstanceId !== runtime.instanceId ||
                  current.driver !== runtime.driver ||
                  current.nativeThreadRef?.nativeId !== provider.nativeThreadRef?.nativeId ||
                  current.runtimeIdentity?.runtimeGeneration !==
                    provider.runtimeIdentity?.runtimeGeneration ||
                  (strictProjection &&
                    current.runtimeIdentity?.evidenceRevision !==
                      provider.runtimeIdentity?.evidenceRevision) ||
                  latest?.runtime !== runtime ||
                  !latest.attachedThreadIds.has(ownerThreadId)
                )
                  return yield* new ProviderRuntimeBindingError({
                    driver: runtime.driver,
                    detail: "The captured control binding changed before dispatch.",
                  });
              }
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderRuntimeBindingError({
                    driver: runtime.driver,
                    detail: "The original control target is unavailable.",
                    cause,
                  }),
              ),
            ),
        );
        const turnMetrics = (operation: string, model?: string) =>
          withMetrics({
            counter: providerTurnsTotal,
            ...(operation === "send" ? { timer: providerTurnDuration } : {}),
            attributes: {
              provider: runtime.driver,
              operation,
              modelFamily: normalizeModelMetricLabel(model),
            },
          });
        // A start, continuation or compaction keeps the session busy until its turn.terminal.
        const busyTurn = <E>(
          value: ProviderAdapter.ProviderAdapterTurnInput,
          run: (input: ReturnType<typeof guardTurnInput>) => Effect.Effect<void, E>,
        ) => {
          const input = guardTurnInput(value);
          return ensureRuntimeThreadAttached(input.threadId).pipe(
            // Failed or stopped starts may omit turn.terminal; clear their turns so sessions can idle.
            Effect.andThen(
              holdThreadLoaded({
                providerSessionId,
                onlyIfRuntime: runtime,
                threadId: input.threadId,
                providerThread: input.providerThread,
              }),
            ),
            Effect.andThen(
              Effect.acquireUseRelease(
                markBusy(
                  providerSessionId,
                  busyTurnKey(input.providerThread.id, input.runOrdinal),
                  runtime,
                ).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
                      providerSessionId,
                      cause,
                    }).pipe(Effect.as(true)),
                  ),
                  // A release between attach and markBusy leaves nothing to mark: fail the
                  // start instead of running it on a runtime being torn down.
                  Effect.flatMap((marked) =>
                    marked
                      ? Effect.void
                      : Effect.fail(
                          new ProviderAdapter.ProviderAdapterTurnStartError({
                            driver: runtime.driver,
                            threadId: input.threadId,
                            providerThreadId: input.providerThread.id,
                            runId: input.runId,
                            cause: "The provider session was released while the turn started.",
                          }),
                        ),
                  ),
                ),
                () =>
                  beforeRuntimeUse(input.threadId, input.runtimePolicy.cwd).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterTurnStartError({
                          driver: runtime.driver,
                          threadId: input.threadId,
                          providerThreadId: input.providerThread.id,
                          runId: input.runId,
                          cause,
                        }),
                    ),
                    Effect.andThen(input.revalidateStartAdmission),
                    Effect.andThen(
                      Effect.suspend(() => run(input)).pipe(
                        Effect.provideService(
                          StartAdmission.CurrentRevalidation,
                          input.revalidateStartAdmission,
                        ),
                      ),
                    ),
                  ),
                (_, exit) =>
                  Exit.isFailure(exit)
                    ? observeActivity(
                        providerSessionId,
                        markIdle(
                          providerSessionId,
                          input.providerThread.id,
                          input.runOrdinal,
                          runtime,
                        ),
                      ).pipe(
                        // A failed start can leave its native thread gone (Claude rejecting a
                        // resume), so the next start must ask the adapter to resume it again.
                        Effect.andThen(
                          forgetProviderThreadLoaded({
                            providerSessionId,
                            threadId: input.threadId,
                            runtime,
                          }),
                        ),
                      )
                    : Effect.void,
              ),
            ),
            (effect) => withRuntimeInvocation(input.threadId, effect),
          );
        };
        return {
          ...runtime,
          ...(runtime.nativeTurnKept === undefined
            ? {}
            : {
                nativeTurnKept: (
                  input: Parameters<NonNullable<typeof runtime.nativeTurnKept>>[0],
                ) =>
                  withBoundThreadInvocation(input.providerThread, runtime.nativeTurnKept!(input)),
              }),
          ...(runtime.injectHistory === undefined
            ? {}
            : {
                injectHistory: (input: Parameters<NonNullable<typeof runtime.injectHistory>>[0]) =>
                  withBoundThreadInvocation(input.providerThread, runtime.injectHistory!(input)),
              }),
          rollbackThread: (input) =>
            withBoundThreadInvocation(input.providerThread, runtime.rollbackThread(input)),
          ...(runtime.mcpApps === undefined
            ? {}
            : {
                mcpApps: {
                  ...runtime.mcpApps,
                  callTool: (
                    input: Parameters<NonNullable<typeof runtime.mcpApps>["callTool"]>[0],
                  ) =>
                    withBoundThreadInvocation(
                      input.providerThread,
                      runtime.mcpApps!.callTool(input),
                    ),
                },
              }),
          ...(runtime.controlGoal === undefined
            ? {}
            : {
                controlGoal: (input: Parameters<NonNullable<typeof runtime.controlGoal>>[0]) =>
                  input.action === "replace"
                    ? withBoundThreadInvocation(
                        input.providerThread,
                        runtime.controlGoal!(input),
                      ).pipe(
                        Effect.orElseSucceed(() => ({
                          outcome: "unavailable" as const,
                          goal: null,
                          reason: "workspace-runtime-use-unavailable",
                        })),
                      )
                    : runtime.controlGoal!(input),
              }),
          // Pi replaces its session snapshot as metadata changes.
          get providerSession() {
            return runtime.providerSession;
          },
          subscribeEvents,
          ...(runtime.captureRuntimeStop === undefined
            ? {}
            : {
                captureRuntimeStop: (provider: OrchestrationV2ProviderThread) =>
                  provider.appThreadId === null
                    ? Effect.succeed(null)
                    : captureCurrentThreadRuntimeStop(provider.appThreadId, { runtime, provider }),
              }),
          events: Stream.unwrap(
            subscribeEvents().pipe(Effect.map((subscription) => subscription.events)),
          ),
          ensureThread: (input) =>
            assertLoadAdmission.pipe(
              Effect.andThen(ensureRuntimeThreadAttached(input.threadId)),
              Effect.andThen(
                beforeRuntimeUse(input.threadId, input.runtimePolicy.cwd).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterEnsureThreadError({
                        driver: runtime.driver,
                        threadId: input.threadId,
                        cause,
                      }),
                  ),
                ),
              ),
              Effect.andThen(
                retainedLoad(
                  input.threadId,
                  JSON.stringify([
                    "ensure",
                    input.threadId,
                    input.existingProviderThread?.id,
                    input.existingProviderThread?.nativeThreadRef,
                    input.modelSelection,
                    input.runtimePolicy,
                    input.forceNewNativeThread,
                  ]),
                  runtime.ensureThread(input),
                  input.existingProviderThread,
                  input,
                ),
              ),
              Effect.tap(({ loaded: providerThread, linkedEnvironments }) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  onlyIfRuntime: runtime,
                  threadId: input.threadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    modelSelection: input.modelSelection,
                    runtimePolicy: input.runtimePolicy,
                  }),
                  linkedEnvironments,
                }),
              ),
              Effect.tap(({ complete }) => complete),
              Effect.map(({ loaded }) => loaded),
              (effect) => withRuntimeInvocation(input.threadId, effect),
            ),
          resumeThread: (input) => {
            const threadId = input.threadId ?? input.providerThread.appThreadId;
            if (threadId === null || threadId === undefined) {
              return Effect.fail(
                new ProviderRuntimeBindingError({
                  driver: runtime.driver,
                  detail: "A native load requires its captured app-thread owner.",
                }),
              );
            }
            const providerThreadKey = providerThreadLoadKey({
              runtime,
              providerThread: input.providerThread,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(input.runtimePolicy === undefined ? {} : { runtimePolicy: input.runtimePolicy }),
            });
            const resumeKey = JSON.stringify([
              "resume",
              providerThreadKey,
              input.modelSelection,
              input.runtimePolicy,
            ]);
            return assertLoadAdmission.pipe(
              Effect.andThen(ensureRuntimeThreadAttached(threadId)),
              Effect.andThen(
                holdThreadLoaded({
                  providerSessionId,
                  onlyIfRuntime: runtime,
                  threadId,
                  providerThread: input.providerThread,
                }),
              ),
              Effect.andThen(
                unloadForLinkedEnvironments({
                  providerSessionId,
                  threadId,
                  providerThread: input.providerThread,
                }),
              ),
              Effect.andThen(
                isProviderThreadLoaded({ providerSessionId, threadId, providerThreadKey }),
              ),
              Effect.flatMap((loaded) =>
                beforeRuntimeUse(threadId, input.runtimePolicy?.cwd).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterResumeThreadError({
                        driver: runtime.driver,
                        providerSessionId,
                        providerThreadId: input.providerThread.id,
                        cause,
                      }),
                  ),
                  Effect.andThen(
                    loaded
                      ? Effect.succeed<CompletedNativeLoad>({
                          loaded: input.providerThread,
                          linkedEnvironments: undefined,
                          complete: Effect.void,
                        })
                      : Effect.gen(function* () {
                          const loadedAt = yield* DateTime.now;
                          const completed = yield* retainedLoad(
                            threadId,
                            resumeKey,
                            runtime.resumeThread(input),
                            input.providerThread,
                            input,
                            undefined,
                            input.providerThread,
                          );
                          const entry = (yield* Ref.get(sessions)).get(
                            sessionKey(providerSessionId),
                          );
                          if (entry?.runtime === runtime) {
                            yield* settleLeftoverSubagents(
                              runtime,
                              threadId,
                              completed.loaded,
                              loadedAt,
                            ).pipe(Effect.ignore({ log: true }), Effect.forkIn(entry.scope));
                          }
                          return completed;
                        }),
                  ),
                ),
              ),
              Effect.tap(({ loaded: providerThread, linkedEnvironments }) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  onlyIfRuntime: runtime,
                  threadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                  linkedEnvironments,
                }),
              ),
              Effect.tap(({ complete }) => complete),
              Effect.map(({ loaded }) => loaded),
              (effect) => withRuntimeInvocation(threadId, effect),
            );
          },
          forkThread: (input) =>
            ensureRuntimeThreadAttached(input.targetThreadId).pipe(
              Effect.andThen(
                beforeRuntimeUse(input.targetThreadId, input.runtimePolicy?.cwd).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterForkThreadError({
                        driver: runtime.driver,
                        providerThreadId: input.sourceProviderThread.id,
                        cause,
                      }),
                  ),
                ),
              ),
              Effect.andThen(
                retainedLoad(
                  input.targetThreadId,
                  JSON.stringify([
                    "fork",
                    input.targetThreadId,
                    input.sourceProviderThread,
                    input.providerTurnId,
                    input.sourceProviderTurns
                      ?.filter((turn) => turn.providerThreadId === input.sourceProviderThread.id)
                      .map((turn) => [turn.id, turn.ordinal, turn.status, turn.nativeTurnRef]),
                    // Publication can fill the native ID before the turn-start write retries.
                    // Match the durable destination here and revalidate the result on every join below.
                    input.targetProviderThread && [
                      input.targetProviderThread.id,
                      input.targetProviderThread.appThreadId,
                      input.targetProviderThread.driver,
                      input.targetProviderThread.providerInstanceId,
                      input.targetProviderThread.providerSessionId,
                      input.targetProviderThread.ownerNodeId,
                    ],
                    input.modelSelection,
                    input.runtimePolicy,
                  ]),
                  Effect.suspend(() => runtime.forkThread(input)),
                  input.targetProviderThread,
                  {
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  },
                  input.sourceProviderThread,
                ),
              ),
              Effect.filterOrFail(
                ({ loaded }) =>
                  (runtime.driver !== "claudeAgent" &&
                    runtime.driver !== "opencode" &&
                    loaded.runtimeIdentity?.runtimeGeneration === undefined) ||
                  input.targetProviderThread === undefined ||
                  ProviderAdapter.matchesForkDestination(
                    loaded,
                    input.targetProviderThread,
                    input.sourceProviderThread,
                    {
                      providerThreadId: input.sourceProviderThread.id,
                      providerTurnId: input.providerTurnId,
                    },
                  ),
                () =>
                  new ProviderRuntimeBindingError({
                    driver: runtime.driver,
                    detail:
                      "The native fork did not return its exact destination and source point.",
                  }),
              ),
              Effect.tap(({ loaded: providerThread, linkedEnvironments }) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  onlyIfRuntime: runtime,
                  threadId: input.targetThreadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                  linkedEnvironments,
                }),
              ),
              Effect.tap(({ complete }) => complete),
              Effect.map(({ loaded }) => loaded),
              (effect) => withRuntimeInvocation(input.targetThreadId, effect),
            ),
          startTurn: (value) =>
            busyTurn(value, (input) =>
              prepareTextCache(input.message.attachments).pipe(
                Effect.andThen(agentFeedbackMode),
                Effect.flatMap((agentFeedback) =>
                  input.revalidateStartAdmission.pipe(
                    Effect.andThen(runtime.startTurn({ ...input, agentFeedback })),
                  ),
                ),
                turnMetrics("send", input.modelSelection.model),
              ),
            ),
          ...(runtime.resumeTurn === undefined
            ? {}
            : {
                resumeTurn: (value: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
                  agentFeedbackMode.pipe(
                    Effect.flatMap((agentFeedback) =>
                      busyTurn(ProviderAdapter.resumeTurnInput(value), (input) => {
                        const { message: _message, resume: _resume, ...rest } = input;
                        return runtime.resumeTurn!({
                          ...rest,
                          messageId: value.messageId,
                          agentFeedback,
                        }).pipe(turnMetrics("resume", input.modelSelection.model));
                      }),
                    ),
                  ),
              }),
          ...(runtime.compactThread === undefined
            ? {}
            : {
                compactThread: (value: ProviderAdapter.ProviderAdapterTurnInput) =>
                  agentFeedbackMode.pipe(
                    Effect.flatMap((agentFeedback) =>
                      busyTurn(value, (input) =>
                        runtime.compactThread!({ ...input, agentFeedback }).pipe(
                          turnMetrics("compact", input.modelSelection.model),
                        ),
                      ),
                    ),
                  ),
              }),
          ...(prepareCompaction === undefined
            ? {}
            : {
                prepareCompaction: (input) =>
                  Effect.acquireUseRelease(
                    Ref.update(preparingCompactions, (count) => count + 1),
                    () =>
                      prepareCompaction(input).pipe(
                        // Only an applied or discarded copy says it is done. Pi's extension takes its copy unseen.
                        Effect.tap((prepared) =>
                          prepared === null || applyPreparedCompaction === undefined
                            ? Effect.void
                            : Ref.update(readyCompactions, (ready) =>
                                new Set(ready).add(prepared.nativeThreadId),
                              ),
                        ),
                      ),
                    () => Ref.update(preparingCompactions, (count) => count - 1),
                  ),
              }),
          ...(applyPreparedCompaction === undefined
            ? {}
            : {
                applyPreparedCompaction: (input) =>
                  applyPreparedCompaction(input).pipe(
                    Effect.ensuring(releaseReadyCompaction(input.prepared)),
                  ),
              }),
          ...(discardPreparedCompaction === undefined
            ? {}
            : {
                discardPreparedCompaction: (prepared) =>
                  discardPreparedCompaction(prepared).pipe(
                    Effect.ensuring(releaseReadyCompaction(prepared)),
                  ),
              }),
          ...(runtime.compactForContextHandoff === undefined
            ? {}
            : {
                compactForContextHandoff: (value: ProviderAdapter.ProviderAdapterTurnInput) => {
                  const input = guardTurnInput(value);
                  return withBoundThreadInvocation(
                    input.providerThread,
                    Effect.gen(function* () {
                      const activityKey = `${busyTurnKey(input.providerThread.id, input.runOrdinal)}:handoff:${input.attemptId}`;
                      yield* ensureRuntimeThreadAttached(input.threadId);
                      yield* holdThreadLoaded({
                        providerSessionId,
                        threadId: input.threadId,
                        providerThread: input.providerThread,
                        onlyIfRuntime: runtime,
                      });
                      // The caller scope spans compaction, injection and prompt dispatch.
                      // Its separate lease must never clear the original turn's activity.
                      yield* Effect.acquireRelease(
                        markBusy(providerSessionId, activityKey, runtime).pipe(
                          Effect.mapError(
                            (cause) =>
                              new ProviderRuntimeBindingError({
                                driver: runtime.driver,
                                detail: "Cannot retain the original handoff compaction activity.",
                                cause,
                              }),
                          ),
                          Effect.flatMap((marked) =>
                            marked
                              ? Effect.void
                              : Effect.fail(
                                  new ProviderRuntimeBindingError({
                                    driver: runtime.driver,
                                    detail:
                                      "The captured runtime was released before handoff compaction.",
                                  }),
                                ),
                          ),
                        ),
                        () =>
                          observeActivity(
                            providerSessionId,
                            markIdle(
                              providerSessionId,
                              input.providerThread.id,
                              input.runOrdinal,
                              runtime,
                              activityKey,
                            ),
                          ),
                      );
                      yield* input.revalidateStartAdmission;
                      return yield* runtime.compactForContextHandoff!(input).pipe(
                        Effect.provideService(
                          StartAdmission.CurrentRevalidation,
                          input.revalidateStartAdmission,
                        ),
                      );
                    }),
                    input.runtimePolicy.cwd,
                  );
                },
              }),
          steerTurn: Effect.fn("ProviderSessionManager.steerTurn")(function* (input) {
            const claim = yield* Effect.serviceOption(CurrentEffectClaim);
            const revalidateSteerAdmission = Effect.gen(function* () {
              if (Option.isSome(claim)) {
                yield* claim.value.check.pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderRuntimeBindingError({
                        driver: runtime.driver,
                        detail: "The steering effect no longer has the captured claim.",
                        cause,
                      }),
                  ),
                );
              }
              yield* assertControlTarget(input.providerThread, {
                threadId: input.threadId,
                strictProjection: true,
              });
              yield* beforeRuntimeUse(input.threadId).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: runtime.driver,
                      detail: "Cannot validate the original workspace before steering.",
                      cause,
                    }),
                ),
              );
            });
            return yield* observeActivity(
              providerSessionId,
              touchActivity(providerSessionId, { onlyIfRuntime: runtime }),
            ).pipe(
              Effect.andThen(revalidateSteerAdmission),
              Effect.andThen(prepareTextCache(input.message.attachments)),
              Effect.andThen(
                runtime
                  .steerTurn({ ...input, revalidateSteerAdmission })
                  .pipe(turnMetrics("steer")),
              ),
              (effect) => withRuntimeInvocation(input.threadId, effect),
            );
          }),
          ...(runtime.stopTaskAndConfirm === undefined
            ? {}
            : {
                stopTaskAndConfirm: (
                  input: Parameters<NonNullable<typeof runtime.stopTaskAndConfirm>>[0],
                ) =>
                  observeActivity(
                    providerSessionId,
                    touchActivity(providerSessionId, { onlyIfRuntime: runtime }),
                  ).pipe(
                    Effect.andThen(
                      assertControlTarget(input.providerThread, { strictProjection: true }),
                    ),
                    Effect.andThen(runtime.stopTaskAndConfirm!(input)),
                  ),
              }),
          // A provider starved of memory can stop answering, so no caller may wait on it unbounded.
          interruptTurn: (input) =>
            observeActivity(
              providerSessionId,
              touchActivity(providerSessionId, { onlyIfRuntime: runtime }),
            ).pipe(
              Effect.andThen(
                assertControlTarget(input.providerThread, {
                  interruptTurnId: input.providerTurnId,
                }),
              ),
              Effect.andThen(
                runtime.interruptTurn(input).pipe(
                  Effect.timeoutOrElse({
                    duration: PROVIDER_INTERRUPT_TIMEOUT_MS,
                    orElse: () =>
                      Effect.fail(
                        new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver: runtime.driver,
                          providerThreadId: input.providerThread.id,
                          providerTurnId: input.providerTurnId,
                          timeoutMs: PROVIDER_INTERRUPT_TIMEOUT_MS,
                        }),
                      ),
                  }),
                  turnMetrics("interrupt"),
                ),
              ),
            ),
          respondToRuntimeRequest: (input) =>
            observeActivity(
              providerSessionId,
              touchActivity(providerSessionId, { onlyIfRuntime: runtime }),
            ).pipe(
              Effect.andThen(
                runtimeUseGuard.beforeResponse(runtime, input).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: runtime.driver,
                        detail: "Cannot validate the original runtime request before response.",
                        cause,
                      }),
                  ),
                ),
              ),
              Effect.andThen(
                runtime
                  .respondToRuntimeRequest(input)
                  .pipe(turnMetrics("runtime-request-response")),
              ),
              withRuntimeOperation,
            ),
        };
      };

      const persistProviderSessionUpdate = Effect.fn(
        "ProviderSessionManager.persistProviderSessionUpdate",
      )(
        function* (
          entry: LiveSessionEntry,
          event: Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_session.updated" }
          >,
          replaceByThread?: ReadonlyMap<ThreadId, number>,
        ) {
          const key = sessionKey(entry.runtime.providerSessionId);
          const current = (yield* Ref.get(sessions)).get(key);
          if (current?.runtime !== entry.runtime) return [];
          const replaceProviderSessionSequences = [...current.attachedThreadIds].flatMap((id) => {
            const seq = replaceByThread?.get(id);
            return seq === undefined ? [] : [seq];
          });
          return yield* writeProviderSessionEvents({
            runtime: entry.runtime,
            threadIds: current.attachedThreadIds,
            type: "provider-session.updated",
            payload: event.providerSession,
            onlyIf: Ref.get(sessions).pipe(
              Effect.map((m) => m.get(key)?.runtime === entry.runtime),
            ),
            replaceProviderSessionSequences,
          });
        },
        (effect, entry) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.status-persist-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );

      const makeRetryStallWatch = (entry: LiveSessionEntry) => {
        const runningRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stalledRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stallTimers = new Map<ProviderTurnId, Fiber.Fiber<void>>();
        // Completed by a stalled turn's terminal event, which ends the wait on its stop.
        const terminalSignals = new Map<ProviderTurnId, Deferred.Deferred<void>>();
        // Claude and Pi keep the retry row running while a recovered reply streams, so any
        // event on the retry's thread counts as the provider being alive.
        const activeSinceCheck = new Set<ProviderTurnId>();
        const noteThreadActivity = (event: ProviderAdapter.ProviderAdapterEvent) => {
          if (runningRetries.size === 0) return;
          const threadId =
            event.type === "turn_item.updated"
              ? event.turnItem.threadId
              : event.type === "message.updated"
                ? event.message.threadId
                : event.type === "node.updated"
                  ? event.node.threadId
                  : event.type === "plan.updated"
                    ? event.plan.threadId
                    : undefined;
          if (threadId === undefined) return;
          for (const item of runningRetries.values()) {
            if (item.threadId === threadId) activeSinceCheck.add(item.providerTurnId);
          }
        };
        // The retry is neither superseded by a newer announcement nor settled by a terminal.
        const isUnsettledStall = (item: ProviderRetryItem) => {
          const running = runningRetries.get(item.providerTurnId);
          return (
            running === item ||
            (running === undefined && stalledRetries.get(item.providerTurnId) === item)
          );
        };
        // A provider that ignores the stop would hold its thread running forever, so the session
        // is replaced the way a failed event stream replaces it. Detached: the release closes
        // the pump this timer belongs to.
        const escalateStalledRetry = Effect.fn("ProviderSessionManager.escalateStalledRetry")(
          function* (
            item: ProviderRetryItem,
            reason: StalledRetryEscalation.StalledRetryEscalationReason,
          ) {
            const current = (yield* Ref.get(sessions)).get(
              sessionKey(entry.runtime.providerSessionId),
            );
            if (current?.runtime !== entry.runtime || !isUnsettledStall(item)) return;
            yield* Effect.logWarning("orchestration-v2.provider-retry-stall-escalated", {
              providerSessionId: entry.runtime.providerSessionId,
              providerTurnId: item.providerTurnId,
              reason,
            });
            const cause = Cause.fail(
              new ProviderAdapter.ProviderAdapterEventStreamError({
                driver: entry.runtime.driver,
                providerSessionId: entry.runtime.providerSessionId,
                raisedByT3: true,
                cause: "The provider did not end a turn whose retry stalled.",
              }),
            );
            yield* entry.failureOwnership.permit.withPermits(1)(
              Effect.sync(() => {
                entry.failureOwnership.failed = true;
              }),
            );
            yield* releaseEntry({
              providerSessionId: entry.runtime.providerSessionId,
              onlyIfRuntime: entry.runtime,
              reason: "runtime_error",
              detail: makeProviderFailure({ cause }).message,
              eventStreamCause: cause,
            }).pipe(
              logReleaseFailure(entry.runtime.providerSessionId),
              Effect.forkIn(layerScope),
              Effect.asVoid,
            );
          },
        );
        // Stops the stalled turn; its interrupted terminal is then reported as the retry's failure.
        // A stop that times out, fails or never ends the turn is followed through, not abandoned.
        const stopStalledRetry = Effect.fn("ProviderSessionManager.stopStalledRetry")(
          function* (item: ProviderRetryItem) {
            if (runningRetries.get(item.providerTurnId) !== item) return;
            // The terminal this stop causes must not interrupt the stop itself.
            stallTimers.delete(item.providerTurnId);
            const current = (yield* Ref.get(sessions)).get(
              sessionKey(entry.runtime.providerSessionId),
            );
            if (current?.runtime !== entry.runtime) return;
            const { providerThread } = yield* projectionStore.getProviderControlContext(
              item.threadId,
              { providerThreadId: item.providerThreadId, providerTurnId: item.providerTurnId },
            );
            if (providerThread === undefined || runningRetries.get(item.providerTurnId) !== item)
              return;
            stalledRetries.set(item.providerTurnId, item);
            const terminal = yield* Deferred.make<void>();
            terminalSignals.set(item.providerTurnId, terminal);
            yield* StalledRetryEscalation.stopStalledRetry({
              interrupt: entry.exposedRuntime.interruptTurn({
                providerThread,
                providerTurnId: item.providerTurnId,
              }),
              terminal,
              // A slow stop can still end the turn later, so that terminal keeps the retry failure.
              onInterruptFailure: (cause) =>
                Effect.logWarning(
                  Option.exists(
                    Cause.findErrorOption(cause),
                    (error) => error._tag === "ProviderAdapterInterruptTimeoutError",
                  )
                    ? "orchestration-v2.provider-retry-stall-stop-timed-out"
                    : "orchestration-v2.provider-retry-stall-stop-failed",
                  { providerSessionId: entry.runtime.providerSessionId, cause },
                ),
              escalate: (reason) => escalateStalledRetry(item, reason),
            }).pipe(
              Effect.ensuring(Effect.sync(() => terminalSignals.delete(item.providerTurnId))),
            );
          },
          (effect, item) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.provider-retry-stall-stop-failed", {
                  providerSessionId: entry.runtime.providerSessionId,
                  cause,
                }).pipe(
                  // Without a stop to wait on, the thread still must not stay running forever.
                  Effect.andThen(
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.void
                      : escalateStalledRetry(item, "interrupt_failed"),
                  ),
                ),
              ),
            ),
        );
        const stopStallTimer = (providerTurnId: ProviderTurnId) => {
          const fiber = stallTimers.get(providerTurnId);
          stallTimers.delete(providerTurnId);
          activeSinceCheck.delete(providerTurnId);
          return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
        };
        const trackProviderRetry = (
          event: ProviderAdapter.ProviderAdapterEvent,
        ): {
          readonly event: ProviderAdapter.ProviderAdapterEvent;
          readonly armed?: ProviderRetryItem;
          readonly settled?: ProviderTurnId;
          /** The turn's terminal event, which ends the wait on a stalled retry's stop. */
          readonly terminated?: ProviderTurnId;
        } => {
          noteThreadActivity(event);
          if (event.type === "turn_item.updated") {
            const item = event.turnItem;
            if (
              item.type !== "error" ||
              item.retry === undefined ||
              item.providerTurnId === null ||
              item.providerThreadId === null
            )
              return { event };
            const retryItem = {
              ...item,
              providerTurnId: item.providerTurnId,
              providerThreadId: item.providerThreadId,
              retry: item.retry,
            };
            if (item.status === "running") {
              runningRetries.set(retryItem.providerTurnId, retryItem);
              return { event, armed: retryItem };
            }
            // A stall marker is set only once the stop is sent, so only the terminal clears it.
            runningRetries.delete(retryItem.providerTurnId);
            return { event, settled: retryItem.providerTurnId };
          }
          if (event.type === "provider_turn.updated") {
            if (event.providerTurn.status === "running") return { event };
            runningRetries.delete(event.providerTurn.id);
            const settled = event.providerTurn.id;
            return stalledRetries.has(settled) &&
              (event.providerTurn.status === "interrupted" ||
                event.providerTurn.status === "cancelled")
              ? {
                  event: { ...event, providerTurn: { ...event.providerTurn, status: "failed" } },
                  settled,
                }
              : { event, settled };
          }
          if (event.type !== "turn.terminal") return { event };
          runningRetries.delete(event.providerTurnId);
          const stalled = stalledRetries.get(event.providerTurnId);
          stalledRetries.delete(event.providerTurnId);
          const settled = event.providerTurnId;
          if (
            stalled === undefined ||
            (event.status !== "interrupted" && event.status !== "cancelled")
          )
            return { event, settled, terminated: settled };
          return {
            settled,
            terminated: settled,
            event: {
              type: "turn.terminal",
              driver: event.driver,
              providerThreadId: event.providerThreadId,
              providerTurnId: event.providerTurnId,
              runOrdinal: event.runOrdinal,
              failureItemOrdinal: stalled.ordinal,
              failureItemId: stalled.id,
              status: "failed",
              failure: { ...stalled.failure, retryable: false },
              retry: stalled.retry,
              ...(stalled.startedAt === null ? {} : { retryStartedAt: stalled.startedAt }),
              threadDisposition: event.threadDisposition,
              ...(event.retainedRuntimeRequestIds === undefined
                ? {}
                : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
            },
          };
        };
        return {
          track: trackProviderRetry,
          // Runs for every provider event; spans would be per-event noise. Timers are children
          // of the pump fiber, so a released session takes them down.
          update: Effect.fnUntraced(function* (tracked: ReturnType<typeof trackProviderRetry>) {
            if (tracked.terminated !== undefined) {
              const signal = terminalSignals.get(tracked.terminated);
              if (signal !== undefined) yield* Deferred.succeed(signal, undefined);
            }
            const item = tracked.armed;
            if (item === undefined) {
              if (tracked.settled !== undefined) yield* stopStallTimer(tracked.settled);
              return;
            }
            yield* stopStallTimer(item.providerTurnId);
            const window = Duration.sum(
              PROVIDER_RETRY_STALL_TIMEOUT,
              Duration.millis(item.retry.retryDelayMs ?? 0),
            );
            const timer = yield* Effect.gen(function* () {
              // Only a thread that stayed silent for a whole window has stalled.
              do {
                activeSinceCheck.delete(item.providerTurnId);
                yield* Effect.sleep(window);
              } while (activeSinceCheck.has(item.providerTurnId));
              yield* stopStalledRetry(item);
            }).pipe(Effect.forkChild({ startImmediately: true }));
            stallTimers.set(item.providerTurnId, timer);
          }),
        };
      };

      // Reuse idle rescheduling only once pinned so high-rate foreground deltas never churn timers.
      const refreshPinnedIdle = (entry: LiveSessionEntry) =>
        Ref.get(sessions).pipe(
          Effect.flatMap((current) => {
            const currentEntry = current.get(sessionKey(entry.runtime.providerSessionId));
            if (currentEntry?.runtime !== entry.runtime || currentEntry.pinnedSinceMs === null) {
              return Effect.void;
            }
            return observeActivity(
              entry.runtime.providerSessionId,
              touchActivity(entry.runtime.providerSessionId, { providerActivity: true }),
            );
          }),
        );

      const makeSessionUpdatePersister = (
        entry: LiveSessionEntry,
        initialPersisted: OrchestrationV2ProviderSession,
      ) => {
        const lock = Semaphore.makeUnsafe(1);
        let lastPersisted = initialPersisted;
        let lastExtensionAt: number | null = null;
        let pendingExtension: Extract<
          ProviderAdapter.ProviderAdapterEvent,
          { readonly type: "provider_session.updated" }
        > | null = null;
        let flushFiber: Fiber.Fiber<void> | null = null;
        const replacedSeqs = new Map<ThreadId, number>();
        const cancel = Effect.suspend(() => {
          const fiber = flushFiber;
          flushFiber = null;
          return fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);
        });
        const commit = Effect.fnUntraced(function* (
          event: NonNullable<typeof pendingExtension>,
          extensionOnly: boolean,
        ) {
          const committed = yield* persistProviderSessionUpdate(entry, event, replacedSeqs);
          if (committed.length === 0) return;
          lastPersisted = event.providerSession;
          for (const stored of committed) {
            if (extensionOnly) replacedSeqs.set(stored.event.threadId, stored.sequence);
            else replacedSeqs.delete(stored.event.threadId);
          }
          if (extensionOnly) lastExtensionAt = yield* Clock.currentTimeMillis;
        });
        const flush = lock.withPermit(
          Effect.gen(function* () {
            flushFiber = null;
            const next = pendingExtension;
            pendingExtension = null;
            if (
              next &&
              !NodeUtil.isDeepStrictEqual(
                lastPersisted.extensionStatuses ?? [],
                next.providerSession.extensionStatuses ?? [],
              )
            )
              yield* commit(next, true);
          }),
        );
        const persist = (event: NonNullable<typeof pendingExtension>) =>
          lock.withPermit(
            Effect.gen(function* () {
              const extensionOnly = sameSessionExceptExtensionStatuses(
                lastPersisted,
                event.providerSession,
              );
              if (
                extensionOnly &&
                NodeUtil.isDeepStrictEqual(
                  lastPersisted.extensionStatuses ?? [],
                  event.providerSession.extensionStatuses ?? [],
                )
              ) {
                pendingExtension = null;
                return yield* cancel;
              }
              const nowMs = extensionOnly ? yield* Clock.currentTimeMillis : 0;
              const remaining =
                !extensionOnly || lastExtensionAt === null
                  ? 0
                  : EXTENSION_STATUS_PERSIST_INTERVAL_MS - (nowMs - lastExtensionAt);
              if (remaining <= 0) {
                pendingExtension = null;
                yield* cancel;
                return yield* commit(event, extensionOnly);
              }
              pendingExtension = event;
              if (flushFiber === null) {
                flushFiber = yield* Effect.sleep(Duration.millis(remaining)).pipe(
                  Effect.andThen(flush),
                  Effect.forkIn(layerScope),
                );
              }
            }),
          );
        return { persist, cancel };
      };

      const startEventPump = (
        entry: LiveSessionEntry,
        sessionClosed: Deferred.Deferred<void>,
        initialPersisted: OrchestrationV2ProviderSession,
      ) => {
        let stoppedByProvider = false;
        let lastSessionStatus = entry.runtime.providerSession.status;
        const retryStalls = makeRetryStallWatch(entry);
        const sessionUpdates = makeSessionUpdatePersister(entry, initialPersisted);
        return entry.runtime.events.pipe(
          // Some adapters keep their event queue open after their session finalizers finish.
          Stream.interruptWhen(Deferred.await(sessionClosed)),
          Stream.filterEffect((event) => validateProviderEvent(entry.runtime, event)),
          Stream.runForEach((nativeEvent) => {
            if (shutdownSignal.received) return Effect.void;
            // Live output bypasses persistence and subscribers so floods cannot delay domain events.
            if (nativeEvent.type === "command_output.delta") {
              return refreshPinnedIdle(entry).pipe(
                Effect.andThen(commandOutput.append(nativeEvent)),
              );
            }
            // A query process can exit under a live session, after the run's last event.
            if (nativeEvent.type === "background_work.lost") {
              // Jones: make continuation ownership durable before retiring the old wait.
              // A crash rolls back both writes and subscribers never see a gap between them.
              return eventSink
                .withProviderBatch(
                  Effect.gen(function* () {
                    const { threadId, providerThreadId, runtimeEvidence } = nativeEvent;
                    const { providerSessionId } = entry.runtime;
                    const { providerThreads } = yield* projectionStore.getThreadRecords(
                      threadId,
                      ["providerThreads"],
                      { providerThreadIds: [providerThreadId] },
                    );
                    const owner = providerThreads.find((thread) => thread.id === providerThreadId);
                    if (
                      owner?.providerSessionId !== providerSessionId ||
                      owner.providerInstanceId !== entry.runtime.instanceId ||
                      owner.driver !== entry.runtime.driver ||
                      (runtimeEvidence?.runtimeGeneration !== undefined &&
                        owner.runtimeIdentity?.runtimeGeneration !==
                          runtimeEvidence.runtimeGeneration)
                    )
                      return;
                    const released = {
                      threadId,
                      providerThreadId,
                      providerSessionId,
                      scope: entry.scope,
                      providerInstanceId: owner.providerInstanceId,
                      appThreadId: owner.appThreadId,
                      nativeThreadId: owner.nativeThreadRef?.nativeId,
                      driver: owner.driver,
                      runtimeGeneration: owner.runtimeIdentity?.runtimeGeneration,
                      noteLostWork: true,
                      lostItems: [],
                      ...lostQueryTasks(owner.pendingBackgroundTasks ?? [], nativeEvent.tasks),
                    };
                    yield* writeReleasedWorkNote(released, (taskId) =>
                      entry.backgroundTaskRuns.ordinalOf(providerThreadId, taskId),
                    );
                    yield* writeReleasedRosterEvents(released);
                  }),
                )
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver: entry.runtime.driver,
                        providerSessionId: entry.runtime.providerSessionId,
                        raisedByT3: true,
                        cause,
                      }),
                  ),
                );
            }
            if (nativeEvent.type === "provider_thread.updated") {
              entry.backgroundTaskRuns.remember(nativeEvent.providerThread);
            }
            if (nativeEvent.type === "prompt_suggestion.updated") {
              return SubscriptionRef.update(promptSuggestionStore, (current) => {
                const next = new Map(current);
                next.delete(nativeEvent.threadId);
                if (nativeEvent.text === "") return next;
                next.set(nativeEvent.threadId, {
                  runId: nativeEvent.runId,
                  text: nativeEvent.text,
                });
                for (const threadId of next.keys()) {
                  if (next.size <= MAX_PROMPT_SUGGESTIONS) break;
                  next.delete(threadId);
                }
                return next;
              });
            }
            const tracked = retryStalls.track(nativeEvent);
            const event = ProviderEventOrigin.copyProviderEventOrigin(nativeEvent, tracked.event);
            const armRetryStall = retryStalls.update(tracked);
            const releaseLiveOutput =
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              !isOrchestrationV2WorkActive(event.turnItem.status)
                ? commandOutput.finish({
                    threadId: event.turnItem.threadId,
                    itemId: event.turnItem.id,
                  })
                : Effect.void;
            // Metadata can change while idle without extending the runtime's lifetime.
            const metadataOnly =
              event.type === "provider_session.updated" &&
              event.providerSession.status === lastSessionStatus;
            if (event.type === "provider_session.updated") {
              lastSessionStatus = event.providerSession.status;
              if (lastSessionStatus === "stopped") stoppedByProvider = true;
            }
            return armRetryStall.pipe(
              Effect.andThen(
                event.type === "provider_session.updated"
                  ? sessionUpdates.persist(event)
                  : Effect.void,
              ),
              Effect.andThen(
                Effect.gen(function* () {
                  if (
                    event.type === "provider_thread.updated" &&
                    event.providerThread.status === "error"
                  ) {
                    const threadId = event.providerThread.appThreadId;
                    yield* Ref.update(sessions, (sessions) => {
                      const key = sessionKey(entry.runtime.providerSessionId);
                      const latest = sessions.get(key);
                      if (latest?.runtime !== entry.runtime || threadId === null) return sessions;
                      const loadedProviderThreadKeyByThread = new Map(
                        latest.loadedProviderThreadKeyByThread,
                      );
                      loadedProviderThreadKeyByThread.delete(threadId);
                      return new Map(sessions).set(key, {
                        ...latest,
                        loadedProviderThreadKeyByThread,
                      });
                    });
                  }
                  // Requests and recovered background commands can arrive before a run subscribes.
                  const threadId = sessionScopedArtifactThreadId(event);
                  if (threadId !== undefined) {
                    yield* Effect.gen(function* () {
                      const current = (yield* Ref.get(sessions)).get(
                        sessionKey(entry.runtime.providerSessionId),
                      );
                      if (
                        current?.runtime !== entry.runtime ||
                        ((event.type === "provider_thread.updated" ||
                          event.type === "runtime_identity.observed" ||
                          event.type === "subagent.updated" ||
                          (event.type === "turn_item.updated" && event.sessionScoped === true)) &&
                          !current.attachedThreadIds.has(threadId))
                      )
                        return;
                      yield* providerEventIngestor
                        .ingestNormalized({
                          providerSessionId: entry.runtime.providerSessionId,
                          providerInstanceId: entry.runtime.instanceId,
                          threadId,
                          event,
                        })
                        .pipe(
                          Effect.mapError(
                            (cause) =>
                              new ProviderAdapter.ProviderAdapterEventStreamError({
                                driver: entry.runtime.driver,
                                providerSessionId: entry.runtime.providerSessionId,
                                raisedByT3: true,
                                cause,
                              }),
                          ),
                        );
                    }).pipe(entry.requestEventPermit.withPermits(1));
                  } else {
                    yield* publishToSubscribers(entry.eventSubscribers, event);
                  }
                  yield* releaseLiveOutput;
                  if (nativeEvent.type === "turn_item.updated") {
                    entry.runtime.onTurnItemDelivered?.(nativeEvent.turnItem);
                  }
                }),
              ),
              // A waiting update can release the session immediately when activity reschedules it.
              Effect.andThen(
                observeActivity(
                  entry.runtime.providerSessionId,
                  event.type === "turn.terminal"
                    ? markIdle(
                        entry.runtime.providerSessionId,
                        event.providerThreadId,
                        event.runOrdinal,
                        entry.runtime,
                      )
                    : metadataOnly
                      ? Effect.void
                      : touchActivity(entry.runtime.providerSessionId, {
                          providerActivity: true,
                          onlyIfRuntime: entry.runtime,
                        }),
                ),
              ),
            );
          }),
          Effect.ensuring(sessionUpdates.cancel),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              if (shutdownSignal.received) return;
              const current = (yield* Ref.get(sessions)).get(
                sessionKey(entry.runtime.providerSessionId),
              );
              if (current?.runtime !== entry.runtime) {
                return;
              }
              if (stoppedByProvider && Exit.isSuccess(exit)) {
                yield* releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  onlyIfRuntime: entry.runtime,
                  reason: "manual_shutdown",
                  gracefulSubscribers: true,
                }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
                return;
              }
              // Subscribers read an interrupt as server shutdown, so keep it for that.
              const cause =
                Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                  ? exit.cause
                  : Cause.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver: entry.runtime.driver,
                        providerSessionId: entry.runtime.providerSessionId,
                        raisedByT3: true,
                        cause: "Provider event stream ended unexpectedly.",
                      }),
                    );
              // lastError is the thread banner, so it gets the same bounded
              // message as a failed turn; the raw cause survives only in the log.
              yield* entry.failureOwnership.permit.withPermits(1)(
                Effect.sync(() => {
                  entry.failureOwnership.failed = true;
                }),
              );
              yield* Effect.logWarning("orchestration-v2.provider-session-runtime-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              });
              yield* releaseEntry({
                providerSessionId: entry.runtime.providerSessionId,
                onlyIfRuntime: entry.runtime,
                reason: "runtime_error",
                detail: makeProviderFailure({ cause }).message,
                eventStreamCause: cause,
              }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
            }),
          ),
          Effect.ensuring(Deferred.succeed(entry.eventPumpSettled, undefined)),
          Effect.forkIn(layerScope),
        );
      };

      // A reconfigured instance stops its processes; a cached session on it would fail every turn.
      const releaseWhenRetired = Effect.fn("ProviderSessionManager.releaseWhenRetired")(function* (
        entry: LiveSessionEntry,
        retired: Effect.Effect<void>,
        sessionClosed: Deferred.Deferred<void>,
      ) {
        const providerSessionId = entry.runtime.providerSessionId;
        const key = sessionKey(providerSessionId);
        yield* Effect.raceFirst(
          retired.pipe(Effect.as(true)),
          Deferred.await(sessionClosed).pipe(Effect.as(false)),
        ).pipe(
          Effect.flatMap((isRetired) =>
            !isRetired || shutdownSignal.received
              ? Effect.void
              : releaseEntry({
                  providerSessionId,
                  reason: "manual_shutdown",
                  detail: `Provider instance ${entry.runtime.instanceId} was reconfigured.`,
                  // A replacement opened under the same id belongs to the new instance.
                  keepIf: Ref.get(sessions).pipe(
                    Effect.map((current) => current.get(key)?.runtime !== entry.runtime),
                  ),
                }).pipe(logReleaseFailure(providerSessionId)),
          ),
          Effect.forkIn(layerScope),
        );
      });

      // Shutdown must fit the launcher's 5 s deadline with up to 15 sessions.
      const sessionScopes = yield* Scope.make();
      yield* Scope.addFinalizer(sessionScopes, scopeClosures.closeAll(closeManagedScope));
      const shutdown = Effect.gen(function* () {
        const activeSessions = [...(yield* Ref.get(sessions)).values()];
        yield* Effect.forEach(
          activeSessions,
          (entry) =>
            releaseEntry({
              providerSessionId: entry.runtime.providerSessionId,
              reason: "server_shutdown",
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.shutdown-release-failed", {
                  providerSessionId: entry.runtime.providerSessionId,
                  cause,
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.withSpan("ProviderSessionManager.shutdown"));
      yield* Effect.addFinalizer(() =>
        shutdown.pipe(
          Effect.ensuring(closeScopeWithin(sessionScopes, { reason: "server_shutdown" })),
        ),
      );

      const equivalentPhysicalObservation = Schema.toEquivalence(PhysicalProcessObservation);
      const readCurrentThreadRuntimeAttachment = Effect.fn(
        "ProviderSessionManager.readCurrentThreadRuntimeAttachment",
      )(function* (threadId: ThreadId) {
        const observedAt = DateTime.formatIso(yield* DateTime.now);
        const unknown = (reason: string): RuntimeAttachment.CurrentThreadRuntimeAttachment => ({
          status: "unknown",
          reason,
          observedAt,
        });
        return yield* Effect.gen(function* () {
          const before = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
          if (before.thread.archivedAt !== null || before.thread.deletedAt !== null)
            return unknown("thread_unavailable");
          const entries = yield* Ref.get(sessions);
          const noResident = Ref.get(sessions).pipe(
            Effect.map(
              (current) =>
                ![...current.values()].some((entry) => entry.attachedThreadIds.has(threadId)),
            ),
          );
          if (![...entries.values()].some((entry) => entry.attachedThreadIds.has(threadId)))
            return { status: "stopped", observedAt, isCurrent: noResident } as const;
          const provider = before.providerThreads.find(
            (thread) => thread.id === before.thread.activeProviderThreadId,
          );
          const generation = provider?.runtimeIdentity?.runtimeGeneration;
          const binding =
            provider === undefined || generation === undefined
              ? undefined
              : runtimeBinding(provider, generation);
          if (binding === undefined || binding.threadId !== threadId)
            return unknown("native_binding_unavailable");
          const key = sessionKey(binding.providerSessionId);
          const entry = entries.get(key);
          if (
            entry === undefined ||
            !entry.attachedThreadIds.has(threadId) ||
            entry.runtime.instanceId !== binding.providerInstanceId ||
            entry.runtime.driver !== binding.driver ||
            entry.runtime.providerSessionId !== binding.providerSessionId
          )
            return unknown("runtime_binding_changed");
          const runtime = entry.runtime;
          const loadedKey = entry.loadedProviderThreadKeyByThread.get(threadId);
          if (loadedKey === undefined) return unknown("runtime_not_loaded");
          const attachedThreadIds = entry.attachedThreadIds;
          const evidenceRevision = provider?.runtimeIdentity?.evidenceRevision ?? null;
          const isCurrent = Effect.gen(function* () {
            const after = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
            const currentProvider = after.providerThreads.find(
              (thread) => thread.id === after.thread.activeProviderThreadId,
            );
            const currentGeneration = currentProvider?.runtimeIdentity?.runtimeGeneration;
            const currentBinding =
              currentProvider === undefined || currentGeneration === undefined
                ? undefined
                : runtimeBinding(currentProvider, currentGeneration);
            const current = (yield* Ref.get(sessions)).get(key);
            return (
              currentBinding !== undefined &&
              equivalentBinding(binding, currentBinding) &&
              (currentProvider?.runtimeIdentity?.evidenceRevision ?? null) === evidenceRevision &&
              current?.runtime === runtime &&
              current.attachedThreadIds === attachedThreadIds &&
              current.attachedThreadIds.has(threadId) &&
              current.loadedProviderThreadKeyByThread.get(threadId) === loadedKey &&
              DateTime.toEpochMillis(after.thread.createdAt) ===
                DateTime.toEpochMillis(before.thread.createdAt) &&
              after.thread.archivedAt === null &&
              after.thread.deletedAt === null
            );
          }).pipe(Effect.catchCause(() => Effect.succeed(false)));
          if (!(yield* isCurrent)) return unknown("runtime_binding_changed");
          const physicalIncarnation = yield* physicalEvidence.read(binding);
          if (!(yield* isCurrent)) return unknown("runtime_binding_changed");
          return {
            status: "attached",
            binding: Object.freeze({ ...binding }),
            evidenceRevision,
            observedAt,
            isCurrent,
            physicalIncarnation,
            physicalIsCurrent: Effect.gen(function* () {
              if (!(yield* isCurrent) || physicalIncarnation.status !== "observed") return false;
              const fresh = yield* physicalEvidence.read(binding);
              return (
                fresh.status === "observed" &&
                equivalentPhysicalObservation(fresh, physicalIncarnation) &&
                (yield* isCurrent)
              );
            }),
          } as const;
        }).pipe(Effect.catchCause(() => Effect.succeed(unknown("runtime_binding_unavailable"))));
      });
      const observeThreadActivity = Effect.fn("ProviderSessionManager.observeThreadActivity")(
        function* (threadId: ThreadId) {
          const unavailable = (reason: string): RuntimeObservation.ProviderRuntimeObservation => ({
            status: "unknown",
            reason,
          });
          const read = Effect.gen(function* () {
            const initialThread = yield* projectionStore.findThread(threadId);
            if (initialThread === null) return unavailable("native_activity_unavailable");
            if (initialThread.activeProviderThreadId === null)
              return unavailable("native_binding_unavailable");
            const firstBefore = yield* projectionStore.getThreadRecords(
              threadId,
              ["providerThreads"],
              { providerThreadIds: [initialThread.activeProviderThreadId] },
            );
            const activeBeforeId = firstBefore.thread.activeProviderThreadId;
            if (activeBeforeId === null) return unavailable("native_binding_unavailable");
            const before =
              activeBeforeId === initialThread.activeProviderThreadId
                ? firstBefore
                : yield* projectionStore.getThreadRecords(threadId, ["providerThreads"], {
                    providerThreadIds: [activeBeforeId],
                  });
            const provider = before.providerThreads.find(
              (thread) => thread.id === before.thread.activeProviderThreadId,
            );
            if (provider?.providerSessionId == null)
              return unavailable("native_binding_unavailable");
            const key = sessionKey(provider.providerSessionId);
            const entry = (yield* Ref.get(sessions)).get(key);
            if (entry === undefined) return unavailable("runtime_not_resident");
            const runtime = entry.runtime;
            if (
              !entry.attachedThreadIds.has(threadId) ||
              runtime.providerSessionId !== provider.providerSessionId ||
              runtime.instanceId !== provider.providerInstanceId ||
              runtime.driver !== provider.driver
            )
              return unavailable("runtime_binding_changed");
            if (runtime.readThreadActivity === undefined)
              return unavailable("native_activity_unsupported");
            const generation = provider.runtimeIdentity?.runtimeGeneration;
            const binding =
              generation === undefined ? undefined : runtimeBinding(provider, generation);
            if (binding === undefined || binding.threadId !== threadId)
              return unavailable("native_binding_unavailable");
            const loadedKey = entry.loadedProviderThreadKeyByThread.get(threadId);
            if (loadedKey === undefined) return unavailable("runtime_not_loaded");
            const sampledAt = yield* Clock.currentTimeMillis;
            const observation = yield* runtime
              .readThreadActivity(provider)
              .pipe(Effect.timeout("3 seconds"));
            const after = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"], {
              providerThreadIds: [provider.id],
            });
            const current = after.providerThreads.find(
              (thread) => thread.id === after.thread.activeProviderThreadId,
            );
            const currentGeneration = current?.runtimeIdentity?.runtimeGeneration;
            const currentBinding =
              current === undefined || currentGeneration === undefined
                ? undefined
                : runtimeBinding(current, currentGeneration);
            const currentEntry = (yield* Ref.get(sessions)).get(key);
            if (
              currentBinding === undefined ||
              !equivalentBinding(binding, currentBinding) ||
              currentEntry?.runtime !== runtime ||
              !currentEntry.attachedThreadIds.has(threadId) ||
              currentEntry.loadedProviderThreadKeyByThread.get(threadId) !== loadedKey ||
              after.thread.archivedAt !== null ||
              after.thread.deletedAt !== null
            )
              return unavailable("runtime_binding_changed");
            if (observation.status === "unknown") return observation;
            if (!equivalentBinding(binding, observation.binding))
              return unavailable("runtime_binding_changed");
            const observedAt = Date.parse(observation.observedAt);
            if (!Number.isFinite(observedAt) || observedAt < sampledAt)
              return unavailable("native_activity_stale");
            return observation;
          });
          return yield* read.pipe(
            Effect.catchCause(() => Effect.succeed(unavailable("native_activity_unavailable"))),
          );
        },
      );

      // Jones: a new run may finish the adapter's retained local publication of its
      // exact binding before admission. It never opens, resumes or stops a runtime.
      const reconcileThreadBindingPublication = Effect.fn(
        "ProviderSessionManager.reconcileThreadBindingPublication",
      )(
        function* (
          input: Parameters<
            NonNullable<ProviderSessionManagerV2Shape["reconcileThreadBindingPublication"]>
          >[0],
        ) {
          const { run, providerThread } = input;
          const providerSessionId = providerThread.providerSessionId;
          if (providerSessionId === null) return null;
          const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
          const reconcile = entry?.runtime.reconcileBindingPublication;
          if (
            entry === undefined ||
            reconcile === undefined ||
            !entry.attachedThreadIds.has(run.threadId)
          )
            return null;
          const nativeThreadId = providerThread.nativeThreadRef?.nativeId ?? null;
          const refused = (cause: unknown) =>
            new ProviderRuntimeBindingError({
              driver: providerThread.driver,
              detail: "The new run no longer owns this retained binding publication.",
              cause,
            });
          const loads = originalThreadLoads.get(entry.runtime);
          const original = loads?.get(run.threadId);
          const publication = original?.publication;
          const ordinaryStart =
            providerThread.driver === "codex" && publication?.ordinaryStart?.runId !== run.id
              ? publication?.ordinaryStart
              : undefined;
          const claim = yield* Effect.serviceOption(CurrentEffectClaim);
          const checkClaim =
            ordinaryStart === undefined
              ? Effect.void
              : Option.isNone(claim)
                ? Effect.fail(refused("A live ordinary start claim is required."))
                : claim.value.use((effect) =>
                    effect.request.type === "provider-turn.start" &&
                    effect.request.runId === run.id &&
                    effect.threadId === run.threadId &&
                    effect.id !== ordinaryStart.effectId &&
                    effect.nativeCreationExecutionReference === undefined
                      ? Effect.void
                      : Effect.fail(refused("The claim does not own the new ordinary start.")),
                  );
          const revalidate = Effect.gen(function* () {
            yield* checkClaim;
            const latestEntry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            const current = yield* projectionStore.getThreadRecords(
              run.threadId,
              ["runs", "attempts", "providerThreads"],
              {
                runIds:
                  ordinaryStart !== undefined && publication !== undefined
                    ? [run.id, ordinaryStart.runId]
                    : [run.id],
                attemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
                providerThreadIds: [providerThread.id],
              },
            );
            const currentRun = current.runs.find((candidate) => candidate.id === run.id);
            const target = current.providerThreads.find(
              (candidate) => candidate.id === providerThread.id,
            );
            if (
              run.activeAttemptId === null ||
              run.status !== "starting" ||
              run.threadId !== providerThread.appThreadId ||
              run.providerThreadId !== providerThread.id ||
              run.providerInstanceId !== providerThread.providerInstanceId ||
              latestEntry === undefined ||
              latestEntry.runtime !== entry.runtime ||
              !latestEntry.attachedThreadIds.has(run.threadId) ||
              entry.runtime.driver !== providerThread.driver ||
              entry.runtime.instanceId !== providerThread.providerInstanceId ||
              entry.runtime.providerSessionId !== providerSessionId ||
              currentRun?.status !== "starting" ||
              currentRun.threadId !== run.threadId ||
              currentRun.activeAttemptId !== run.activeAttemptId ||
              currentRun.providerThreadId !== providerThread.id ||
              currentRun.providerInstanceId !== run.providerInstanceId ||
              !modelSelectionsEqual(currentRun.modelSelection, run.modelSelection) ||
              !current.attempts.some(
                (attempt) =>
                  attempt.id === run.activeAttemptId &&
                  attempt.runId === run.id &&
                  attempt.status === "pending" &&
                  attempt.providerThreadId === providerThread.id &&
                  attempt.providerInstanceId === run.providerInstanceId,
              ) ||
              target?.appThreadId !== run.threadId ||
              target.driver !== providerThread.driver ||
              target.providerInstanceId !== providerThread.providerInstanceId ||
              target.providerSessionId !== providerSessionId ||
              (target.nativeThreadRef !== null &&
                target.nativeThreadRef.driver !== providerThread.driver) ||
              (nativeThreadId !== null && target.nativeThreadRef?.nativeId !== nativeThreadId) ||
              current.thread.deletedAt !== null ||
              current.thread.archivedAt !== null
            )
              return yield* refused(
                "The captured run, attempt, target, or existing runtime changed.",
              );
            if (ordinaryStart !== undefined && publication !== undefined) {
              const source = current.runs.find((candidate) => candidate.id === ordinaryStart.runId);
              const generation = target.runtimeIdentity?.runtimeGeneration;
              const bound =
                generation === undefined ? undefined : runtimeBinding(target, generation);
              const retainedBinding = publication.handle.binding;
              if (
                loads?.get(run.threadId)?.publication !== publication ||
                source?.status !== "failed" ||
                source.startedAt !== null ||
                source.ordinal >= run.ordinal ||
                source.providerThreadId !== providerThread.id ||
                source.providerInstanceId !== providerThread.providerInstanceId ||
                ((generation !== providerThread.runtimeIdentity?.runtimeGeneration ||
                  target.nativeThreadRef?.nativeId !== providerThread.nativeThreadRef?.nativeId) &&
                  (bound === undefined || !equivalentBinding(bound, retainedBinding)))
              )
                return yield* refused("The original failed start or retained binding changed.");
              yield* eventSink.assertRuntimeStopStartAllowed({
                threadId: run.threadId,
                runId: run.id,
              });
            }
            yield* checkClaim;
          }).pipe(Effect.mapError(refused));
          // The fresh claim may finish only this captured local publication. Native
          // execution and unrelated reservations still use their original authority.
          const reconciliation =
            ordinaryStart === undefined ||
            publication === undefined ||
            input.revalidateControl === undefined
              ? undefined
              : {
                  input: publication.input,
                  revalidate,
                  revalidateControl: input.revalidateControl,
                };
          yield* revalidate;
          let recovered = yield* reconcile({
            threadId: run.threadId,
            providerThreadId: providerThread.id,
            nativeThreadId,
            revalidate,
          }).pipe(Effect.provideService(CurrentPublicationReconciliation, reconciliation));
          yield* revalidate;
          if (recovered === null) {
            if (publication === undefined) return null;
            recovered = yield* publication.readCompleted.pipe(
              Effect.provideService(CurrentPublicationReconciliation, reconciliation),
            );
            if (recovered === null)
              return yield* refused("The retained original publication is not complete.");
            yield* revalidate;
          }
          const records = yield* projectionStore.getThreadRecords(
            run.threadId,
            ["providerThreads"],
            { providerThreadIds: [providerThread.id] },
          );
          const current = records.providerThreads.find(
            (candidate) => candidate.id === providerThread.id,
          );
          const generation = recovered.runtimeIdentity?.runtimeGeneration;
          const recoveredBinding =
            generation === undefined ? undefined : runtimeBinding(recovered, generation);
          const currentBinding =
            current === undefined || generation === undefined
              ? undefined
              : runtimeBinding(current, generation);
          if (
            recovered.id !== providerThread.id ||
            recovered.appThreadId !== run.threadId ||
            recovered.providerSessionId !== providerSessionId ||
            recovered.providerInstanceId !== providerThread.providerInstanceId ||
            recovered.driver !== providerThread.driver ||
            recovered.nativeThreadRef?.driver !== providerThread.driver ||
            current === undefined ||
            generation === undefined ||
            recoveredBinding === undefined ||
            currentBinding === undefined ||
            current.runtimeIdentity?.runtimeGeneration !== generation ||
            !equivalentBinding(recoveredBinding, currentBinding)
          )
            return yield* refused(
              "Recovered publication does not match the current exact binding.",
            );
          if (original !== undefined) {
            // Jones: an ensure load captures no prior target; its binding still must match.
            const target = original.target;
            if (
              (target !== undefined &&
                (target.id !== current.id ||
                  target.appThreadId !== run.threadId ||
                  target.driver !== current.driver ||
                  target.providerSessionId !== providerSessionId ||
                  target.providerInstanceId !== current.providerInstanceId ||
                  (target.nativeThreadId !== null &&
                    target.nativeThreadId !== current.nativeThreadRef?.nativeId))) ||
              original.binding === undefined ||
              !equivalentBinding(original.binding, currentBinding)
            )
              return yield* refused("The original load metadata belongs to another binding.");
            const linkedEnvironments = original.linkedEnvironments;
            if (linkedEnvironments === undefined)
              return yield* refused("The original native load settings were not captured.");
            // The recovered key is the key the original load records on success.
            const { modelSelection, runtimePolicy } = original.settings;
            const loadedKey = providerThreadLoadKey({
              runtime: entry.runtime,
              providerThread: current,
              ...(modelSelection === undefined ? {} : { modelSelection }),
              ...(runtimePolicy === undefined ? {} : { runtimePolicy }),
            });
            yield* revalidate;
            const installed = yield* Ref.modify(sessions, (entries) => {
              const latest = entries.get(sessionKey(providerSessionId));
              if (
                latest?.runtime !== entry.runtime ||
                !latest.attachedThreadIds.has(run.threadId) ||
                loads?.get(run.threadId) !== original
              )
                return [false, entries] as const;
              const loadedProviderThreadKeyByThread = new Map(
                latest.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.set(run.threadId, loadedKey);
              const linkedEnvironmentsByThread = new Map(latest.linkedEnvironmentsByThread);
              if (
                linkedEnvironments.value !== undefined &&
                !linkedEnvironmentsByThread.has(run.threadId)
              )
                linkedEnvironmentsByThread.set(run.threadId, linkedEnvironments.value);
              if (!original.awaitsForkRecording) {
                original.completeRetainedLoad?.();
                loads?.delete(run.threadId);
              }
              return [
                true,
                new Map(entries).set(sessionKey(providerSessionId), {
                  ...latest,
                  loadedProviderThreadKeyByThread,
                  linkedEnvironmentsByThread,
                }),
              ] as const;
            });
            if (!installed)
              return yield* refused(
                "The runtime changed before the recovered load could be recorded.",
              );
          }
          return current;
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionLookupError({
                  providerSessionId: input.providerThread.providerSessionId!,
                  cause,
                }),
            ),
          ),
      );

      const detachForTransfer = Effect.fn("ProviderSessionManager.detachForTransfer")(
        function* (
          input: Parameters<ProviderSessionManagerV2Shape["detach"]>[0],
          options?: {
            readonly source: Pick<LiveSessionEntry, "runtime" | "scope">;
            readonly expectedLoadedKey: string | undefined;
            readonly expectedBindings: ReadonlyArray<ProviderRuntimeBinding> | undefined;
            readonly conversationKey: string;
          },
        ) {
          const prior = retirements.find(input.providerSessionId, input.threadId);
          if (prior !== undefined) {
            if (options === undefined)
              yield* RetirementAdmission.awaitWriterRetirement(prior, UNLOAD_THREAD_TIMEOUT_MS);
            return true;
          }
          const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
          if (
            options !== undefined &&
            (entry?.runtime !== options.source.runtime || entry.scope !== options.source.scope)
          )
            return yield* Effect.fail("The source runtime changed before retirement was captured.");
          if (entry === undefined) return true;
          const reused = yield* threadAttachment.withLock(
            threadAttachmentKey(input),
            Effect.gen(function* () {
              const before = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              const proof = before?.completedThreadTransfers.get(input.threadId);
              if (
                proof === undefined ||
                proof.source !== entry.runtime ||
                before?.runtime !== entry.runtime ||
                before.attachedThreadIds.has(input.threadId) ||
                before.loadedProviderThreadKeyByThread.has(input.threadId) ||
                (input.providerThreadId !== undefined &&
                  input.providerThreadId !== proof.providerThreadId) ||
                (input.replacementProviderSessionId !== undefined &&
                  input.replacementProviderSessionId !== proof.replacementProviderSessionId)
              )
                return false;
              const fresh = yield* projectionStore.getThreadRecords(input.threadId, [
                "providerThreads",
              ]);
              const omittedSelector =
                (proof.providerThreadId !== undefined && input.providerThreadId === undefined) ||
                (proof.replacementProviderSessionId !== undefined &&
                  input.replacementProviderSessionId === undefined);
              const selected = selectTransferBindings(
                omittedSelector
                  ? { providerSessionId: input.providerSessionId, threadId: input.threadId }
                  : input,
                entry.runtime,
                fresh.providerThreads,
              );
              const current = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              return (
                current?.runtime === entry.runtime &&
                current.completedThreadTransfers.get(input.threadId) === proof &&
                !current.attachedThreadIds.has(input.threadId) &&
                !current.loadedProviderThreadKeyByThread.has(input.threadId) &&
                selected.complete &&
                selected.bindings.length === proof.bindings.length &&
                selected.bindings.every((binding, index) =>
                  equivalentBinding(binding, proof.bindings[index]!),
                )
              );
            }),
          );
          if (reused) return true;
          const projection = yield* projectionStore.getThreadRecords(input.threadId, [
            "providerThreads",
            "providerTurns",
          ]);
          const { providerThreads, bindings, complete } = selectTransferBindings(
            input,
            entry.runtime,
            projection.providerThreads,
          );
          // Jones: refuse while the source still owns the thread. Once it is detached, a writer
          // that cannot prove its exit blocks every later agent on this thread.
          const refuse = (reason: TransferPreflight.ProviderTransferRefused["reason"]) => {
            transferRefusals.retain(entry.runtime, input.threadId);
            return new TransferPreflight.ProviderTransferRefused({
              providerSessionId: input.providerSessionId,
              reason,
            });
          };
          const originals = (yield* CurrentTransferSource) ?? options?.expectedBindings;
          if (entry.attachedThreadIds.has(input.threadId)) {
            if (transferSourceReplaced(originals, bindings))
              return yield* refuse("source_replaced");
            const obstacle = yield* TransferPreflight.transferObstacle(entry, input.threadId);
            if (obstacle !== undefined) return yield* refuse(obstacle);
          }
          const loadedKey =
            options === undefined
              ? entry.loadedProviderThreadKeyByThread.get(input.threadId)
              : options.expectedLoadedKey;
          const providerThreadsById = new Map(providerThreads.map((thread) => [thread.id, thread]));
          if (options === undefined || loadedKey !== undefined)
            yield* Effect.forEach(
              projection.providerTurns.filter(
                (turn) =>
                  turn.status === "running" && providerThreadsById.has(turn.providerThreadId),
              ),
              (turn) =>
                entry.exposedRuntime.interruptTurn({
                  providerThread: providerThreadsById.get(turn.providerThreadId)!,
                  providerTurnId: turn.id,
                }),
              { concurrency: 1, discard: true },
            );
          // Another agent can load while the old turn is being interrupted.
          const refuseIfReplaced = Effect.gen(function* () {
            const fresh = yield* projectionStore.getThreadRecords(input.threadId, [
              "providerThreads",
            ]);
            const live = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            if (
              live?.attachedThreadIds.has(input.threadId) === true &&
              transferSourceReplaced(
                bindings,
                selectTransferBindings(input, entry.runtime, fresh.providerThreads).bindings,
              )
            )
              return yield* refuse("source_replaced");
          });
          // Capture exclusivity and publish its attachment fence in the same synchronous transition.
          const captured = yield* threadAttachment.withLock(
            threadAttachmentKey(input),
            Ref.modify(sessions, (current): TransferRetirementUpdate => {
              const pending = retirements.find(input.providerSessionId, input.threadId);
              if (pending !== undefined) return [{ pending }, current];
              const latest = current.get(sessionKey(input.providerSessionId));
              if (
                latest?.runtime !== entry.runtime ||
                latest.scope !== entry.scope ||
                !latest.attachedThreadIds.has(input.threadId)
              )
                return [undefined, current];
              const currentLoadedKey = latest.loadedProviderThreadKeyByThread.get(input.threadId);
              if (options !== undefined && currentLoadedKey === undefined) {
                // Idle unload holds this lock while clearing the key and settling its request.
                // The captured producer must still own every selected binding.
                if (
                  !complete ||
                  !AccountTransfer.matchesCapturedWriters(
                    latest.runtime,
                    options.expectedBindings,
                    bindings,
                  )
                )
                  return [loadedKey === undefined ? "ordinary" : undefined, current];
              } else if (currentLoadedKey !== loadedKey) return [undefined, current];
              const attachedThreadIds = new Set(latest.attachedThreadIds);
              attachedThreadIds.delete(input.threadId);
              originalThreadLoads.get(entry.runtime)?.delete(input.threadId);
              const record = retirements.retain({
                source: latest.runtime,
                scope: latest.scope,
                providerSessionId: input.providerSessionId,
                threadIds: new Set([input.threadId]),
                kind: "transfer",
                sessionWide: attachedThreadIds.size === 0,
                ...(options?.conversationKey === undefined
                  ? {}
                  : { conversationKey: options.conversationKey }),
                bindings,
              });
              // Jones: fenced before the lock is released, so a concurrent close cannot complete
              // a record whose proof also needs its processes' exit.
              if (TransferPreflight.closeProvesTransfer(latest, attachedThreadIds.size === 0))
                retirements.completeByOwner(record);
              const loadedProviderThreadKeyByThread = new Map(
                latest.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              const { idleThreadUnloads, idleUnloadFibers } = detachIdleUnloads(
                latest,
                input.threadId,
              );
              return [
                { record, idleUnloadFibers, idleFiber: latest.idleFiber },
                new Map(current).set(sessionKey(input.providerSessionId), {
                  ...latest,
                  attachedThreadIds,
                  loadedProviderThreadKeyByThread,
                  idleThreadUnloads,
                  // Jones: idle timeout must not close a session out from under a pending or
                  // failed transfer retirement and treat elapsed time as retirement proof.
                  idleFiber: null,
                }),
              ];
            }).pipe((capture) => refuseIfReplaced.pipe(Effect.andThen(capture))),
          );
          if (captured === "ordinary") return false;
          if (captured === undefined || "pending" in captured) {
            const pending =
              captured?.pending ?? retirements.find(input.providerSessionId, input.threadId);
            if (pending === undefined)
              return yield* Effect.fail(
                "The source runtime changed before retirement was captured.",
              );
            if (options === undefined)
              yield* RetirementAdmission.awaitWriterRetirement(pending, UNLOAD_THREAD_TIMEOUT_MS);
            return true;
          }
          const { record, idleUnloadFibers, idleFiber } = captured;
          const nativeRetired = Deferred.makeUnsafe<void>();
          const receipts: Array<RuntimeRetirementReceipt> = [];
          let producerExited = false;
          let cleaned = false;
          const cleanupPermit = Semaphore.makeUnsafe(1);
          // Jones: a proven close of the source's scope completes the ledger record without native
          // proof, even after a failed retirement. Its observers and cleanup accept that proof.
          const ledgerProved = Deferred.await(record.proved);
          const finishRetirement = Effect.gen(function* () {
            // Native proof takes precedence whenever it is already recorded.
            const native =
              Deferred.isDoneUnsafe(nativeRetired) ||
              (yield* Effect.raceFirst(
                Deferred.await(nativeRetired).pipe(Effect.as(true)),
                ledgerProved.pipe(Effect.as(false)),
              ));
            if (cleaned) return;
            // Jones: the session's own release owns the rest of a scope close, so only the
            // writer's evidence is dropped here. A later native proof still finishes below.
            if (!native) {
              for (const binding of record.bindings) yield* physicalEvidence.invalidate(binding);
              return;
            }
            if (producerExited) {
              yield* Deferred.await(entry.eventPumpSettled);
              yield* releaseEntry({
                providerSessionId: input.providerSessionId,
                onlyIfRuntime: entry.runtime,
                reason: "manual_shutdown",
                detachedThreadId: input.threadId,
              });
            }
            yield* threadAttachment.withLock(
              threadAttachmentKey(input),
              Ref.update(sessions, (current) => {
                const latest = current.get(sessionKey(input.providerSessionId));
                if (
                  latest?.runtime !== entry.runtime ||
                  latest.scope !== entry.scope ||
                  latest.attachedThreadIds.has(input.threadId) ||
                  latest.loadedProviderThreadKeyByThread.has(input.threadId)
                )
                  return current;
                const completedThreadTransfers = new Map(latest.completedThreadTransfers);
                completedThreadTransfers.set(input.threadId, {
                  source: entry.runtime,
                  bindings: record.bindings,
                  providerThreadId: input.providerThreadId,
                  replacementProviderSessionId: input.replacementProviderSessionId,
                });
                return new Map(current).set(sessionKey(input.providerSessionId), {
                  ...latest,
                  completedThreadTransfers,
                });
              }),
            );
            for (const receipt of receipts) yield* physicalEvidence.invalidate(receipt.binding);
            yield* retirements.complete(record);
            if (input.revokeMcpCredential === true) yield* clearMcpSession(input.threadId);
            yield* scheduleIdleReleaseInternal(input.providerSessionId, {
              onlyIfRuntime: entry.runtime,
            });
            cleaned = true;
          }).pipe(
            cleanupPermit.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeBindingError({
                  driver: entry.runtime.driver,
                  detail: "The captured writer retired, but its manager cleanup is incomplete.",
                  cause,
                }),
            ),
          );
          for (const binding of record.bindings)
            recoveryRetirements.retain(
              binding,
              finishRetirement,
              ledgerProved.pipe(Effect.as({ binding, evidence: "producer_exited" as const })),
            );
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const retire = entry.runtime.retireThreadForTransfer;
              yield* Effect.gen(function* () {
                yield* cancelIdleFiber(idleFiber);
                yield* Effect.forEach(idleUnloadFibers, cancelIdleFiber, {
                  discard: true,
                });
                // Jones: without a per-thread retirement, closing the thread's own session is the
                // proof, but only for an adapter that can confirm its processes exited.
                const closesWithSession = TransferPreflight.closeProvesTransfer(
                  entry,
                  record.sessionWide,
                );
                if (closesWithSession) {
                  // The close alone must not admit the replacement: the exit proof and the
                  // cleanup below come after it.
                  retirements.completeByOwner(record);
                  yield* releaseEntry({
                    providerSessionId: input.providerSessionId,
                    onlyIfRuntime: entry.runtime,
                    reason: "manual_shutdown",
                    ...(input.detail === undefined ? {} : { detail: input.detail }),
                    detachedThreadId: input.threadId,
                  }).pipe(Effect.ignoreCause({ log: true }));
                  // The release returns before a slow close ends.
                  if (
                    !(yield* scopeClosures.closedSuccessfully(entry.scope, { wait: true })) ||
                    !(yield* entry.runtime.closedProcessesExited ?? Effect.succeed(false))
                  )
                    return yield* Effect.fail(
                      "The previous provider session did not close cleanly.",
                    );
                  producerExited = true;
                  for (const binding of record.bindings)
                    receipts.push({ binding, evidence: "producer_exited" });
                } else if (
                  retire === undefined ||
                  !complete ||
                  record.bindings.length !== providerThreads.length
                )
                  return yield* Effect.fail("The captured writer cannot prove retirement.");
                for (const providerThread of closesWithSession ? [] : providerThreads) {
                  const expected = record.bindings.find(
                    (binding) => binding.providerThreadId === providerThread.id,
                  );
                  if (expected === undefined)
                    return yield* Effect.fail("The source binding was not captured.");
                  const receipt = yield* retire!({
                    providerThread,
                    allowProducerRetirement: record.sessionWide,
                  });
                  if (!RetirementLedger.receiptMatches(expected, receipt.binding))
                    return yield* Effect.fail(
                      "The writer retirement receipt does not match the captured source.",
                    );
                  producerExited ||= receipt.evidence === "producer_exited";
                  receipts.push(receipt);
                }
                // Jones: every native receipt is recorded before cleanup may proceed, so the
                // ledger's completion never stands in for one of them.
                for (const receipt of receipts) yield* recoveryRetirements.complete(receipt);
                yield* Deferred.succeed(nativeRetired, undefined);
                yield* finishRetirement;
                for (const binding of record.bindings) recoveryRetirements.settled(binding);
              }).pipe(
                Effect.catchCause((cause) =>
                  Deferred.fail(
                    record.completion,
                    new RetirementLedger.WriterRetirementError({
                      providerSessionId: input.providerSessionId,
                      cause,
                    }),
                  ),
                ),
                Effect.forkDetach({ startImmediately: true }),
              );
            }),
          );
          if (options === undefined)
            yield* RetirementAdmission.awaitWriterRetirement(record, UNLOAD_THREAD_TIMEOUT_MS);
          return true;
        },
        (effect) =>
          effect.pipe(Effect.forkDetach({ startImmediately: true }), Effect.flatMap(Fiber.join)),
      );

      const captureCurrentThreadRuntimeStop = Effect.fn(
        "ProviderSessionManager.captureCurrentThreadRuntimeStop",
      )(
        function* (
          threadId: ThreadId,
          expected?: {
            readonly runtime: ProviderAdapterSessionRuntime;
            readonly provider: OrchestrationV2ProviderThread;
          },
        ) {
          const before = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
          const provider = before.providerThreads.find(
            (row) => row.id === before.thread.activeProviderThreadId,
          );
          const generation = provider?.runtimeIdentity?.runtimeGeneration;
          const evidenceRevision = provider?.runtimeIdentity?.evidenceRevision;
          if (provider === undefined || generation === undefined || evidenceRevision === undefined)
            return null;
          const binding = runtimeBinding(provider, generation);
          if (binding?.threadId !== threadId || provider.nativeThreadRef?.driver !== binding.driver)
            return null;
          const key = sessionKey(binding.providerSessionId);
          const entry = (yield* Ref.get(sessions)).get(key);
          if (
            !entry?.attachedThreadIds.has(threadId) ||
            entry.runtime.providerSessionId !== binding.providerSessionId ||
            entry.runtime.instanceId !== binding.providerInstanceId ||
            entry.runtime.driver !== binding.driver ||
            entry.runtime.captureRuntimeStop === undefined
          )
            return null;
          if (expected !== undefined) {
            const expectedGeneration = expected.provider.runtimeIdentity?.runtimeGeneration;
            const expectedBinding =
              expectedGeneration === undefined
                ? undefined
                : runtimeBinding(expected.provider, expectedGeneration);
            if (
              expected.runtime !== entry.runtime ||
              expectedBinding === undefined ||
              !equivalentBinding(expectedBinding, binding) ||
              expected.provider.nativeThreadRef?.driver !== binding.driver ||
              expected.provider.runtimeIdentity?.evidenceRevision !== evidenceRevision
            )
              return null;
          }
          const loadedKey = entry.loadedProviderThreadKeyByThread.get(threadId);
          const isCapturedAttachment = (
            live: LiveSessionEntry | undefined,
          ): live is LiveSessionEntry =>
            live?.runtime === entry.runtime &&
            live.scope === entry.scope &&
            live.attachedThreadIds.has(threadId) &&
            live.loadedProviderThreadKeyByThread.get(threadId) === loadedKey;
          const captured = yield* entry.runtime.captureRuntimeStop(provider);
          if (
            captured === null ||
            !equivalentBinding(binding, captured.binding) ||
            captured.evidenceRevision !== evidenceRevision
          )
            return null;
          const isCurrent = Effect.gen(function* () {
            if (!(yield* captured.isCurrent)) return false;
            const fresh = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"]);
            const current = fresh.providerThreads.find(
              (row) => row.id === fresh.thread.activeProviderThreadId,
            );
            const currentGeneration = current?.runtimeIdentity?.runtimeGeneration;
            const currentBinding =
              current === undefined || currentGeneration === undefined
                ? undefined
                : runtimeBinding(current, currentGeneration);
            const live = (yield* Ref.get(sessions)).get(key);
            return (
              currentBinding !== undefined &&
              equivalentBinding(currentBinding, binding) &&
              current?.nativeThreadRef?.driver === binding.driver &&
              current?.runtimeIdentity?.evidenceRevision === evidenceRevision &&
              isCapturedAttachment(live) &&
              fresh.thread.deletedAt === null &&
              fresh.thread.archivedAt === null
            );
          }).pipe(Effect.catchCause(() => Effect.succeed(false)));
          if (!(yield* isCurrent)) return null;
          const retirement = captured.retirement;
          if (retirement !== undefined && !equivalentBinding(retirement.binding, captured.binding))
            return null;
          let retirementFiber:
            | Fiber.Fiber<
                ProviderAdapter.RuntimeRetirementReceipt,
                ProviderAdapter.ProviderAdapterError
              >
            | undefined;
          const observeRetirement =
            retirement === undefined
              ? undefined
              : retirement.awaitRetired.pipe(
                  Effect.flatMap((receipt) => {
                    if (!equivalentBinding(receipt.binding, captured.binding))
                      return Effect.fail(
                        new ProviderAdapter.ProviderRuntimeBindingError({
                          driver: entry.runtime.driver,
                          detail: "Retirement did not match the captured runtime.",
                        }),
                      );
                    if (
                      receipt.evidence === "thread_closed" &&
                      entry.supportsMultipleProviderThreads
                    )
                      return Effect.gen(function* () {
                        const capturedIdle = yield* threadAttachment.withLock(
                          threadAttachmentKey({
                            providerSessionId: captured.binding.providerSessionId,
                            threadId,
                          }),
                          Ref.modify(sessions, (all) => {
                            const current = all.get(key);
                            // A shared runtime can load a successor before the old thread closes.
                            if (!isCapturedAttachment(current)) return [null, all] as const;
                            const retired = retirements.retain({
                              source: entry.runtime,
                              scope: entry.scope,
                              providerSessionId: captured.binding.providerSessionId,
                              threadIds: new Set([threadId]),
                              kind: "transfer",
                              sessionWide: false,
                              bindings: [captured.binding],
                            });
                            const attachedThreadIds = new Set(current.attachedThreadIds);
                            attachedThreadIds.delete(threadId);
                            const loadedProviderThreadKeyByThread = new Map(
                              current.loadedProviderThreadKeyByThread,
                            );
                            loadedProviderThreadKeyByThread.delete(threadId);
                            const { idleThreadUnloads, idleUnloadFibers } = detachIdleUnloads(
                              current,
                              threadId,
                            );
                            originalThreadLoads.get(entry.runtime)?.delete(threadId);
                            return [
                              { idleUnloadFibers, retired },
                              new Map(all).set(key, {
                                ...current,
                                attachedThreadIds,
                                loadedProviderThreadKeyByThread,
                                idleThreadUnloads,
                              }),
                            ] as const;
                          }),
                        );
                        if (capturedIdle !== null) {
                          yield* Effect.forEach(capturedIdle.idleUnloadFibers, cancelIdleFiber, {
                            discard: true,
                          });
                        }
                        yield* physicalEvidence.invalidate(captured.binding);
                        if (capturedIdle !== null) {
                          yield* retirements.complete(capturedIdle.retired);
                          yield* scheduleIdleReleaseInternal(captured.binding.providerSessionId, {
                            onlyIfRuntime: entry.runtime,
                          });
                        }
                        return receipt;
                      });
                    // Native exit is not subscriber ingestion. The original pump owns
                    // its queued terminal batch and acknowledges its drain before disposal.
                    return Effect.gen(function* () {
                      yield* Deferred.await(entry.eventPumpSettled);
                      yield* releaseEntry({
                        providerSessionId: captured.binding.providerSessionId,
                        onlyIfRuntime: entry.runtime,
                        reason: "manual_shutdown",
                        detachedThreadId: threadId,
                      });
                      yield* physicalEvidence.invalidate(captured.binding);
                      return receipt;
                    }).pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProviderAdapter.ProviderRuntimeBindingError({
                            driver: entry.runtime.driver,
                            detail: "Captured runtime cleanup failed.",
                            cause,
                          }),
                      ),
                    );
                  }),
                );
          return {
            ...captured,
            isCurrent,
            ...(retirement === undefined
              ? {}
              : {
                  retirement: {
                    ...retirement,
                    awaitRetired: Effect.uninterruptibleMask((restore) =>
                      Effect.gen(function* () {
                        // A failed observation stopped nothing, so the next caller observes again.
                        if (
                          retirementFiber === undefined ||
                          retirementFiber.pollUnsafe()?._tag === "Failure"
                        )
                          retirementFiber = yield* restore(observeRetirement!).pipe(
                            Effect.forkIn(layerScope),
                          );
                        return yield* restore(Fiber.join(retirementFiber));
                      }),
                    ),
                  },
                }),
          } satisfies ProviderAdapter.CapturedRuntimeStop;
        },
        Effect.catchCause(() => Effect.succeed(null)),
      );

      const checkDriver = (
        input: {
          readonly providerSessionId: ProviderSessionId;
          readonly instanceId: ProviderInstanceId;
          readonly expectedDriver?: ProviderDriverKind | undefined;
        },
        driver: ProviderDriverKind,
      ) =>
        input.expectedDriver !== undefined && input.expectedDriver !== driver
          ? new ProviderSessionOpenError({
              instanceId: input.instanceId,
              providerSessionId: input.providerSessionId,
              cause:
                "This thread belongs to a different provider integration. Choose another provider to continue.",
            })
          : Effect.void;
      const lookupAdapter = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly instanceId: ProviderInstanceId;
      }) =>
        registry.get(input.instanceId).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSessionOpenError({
                instanceId: input.instanceId,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );

      return ProviderSessionManagerV2.of({
        shutdown,
        checkCompatible: Effect.fn("ProviderSessionManagerV2.checkCompatible")(function* (input) {
          const live = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
          yield* checkDriver(input, live?.runtime.driver ?? (yield* lookupAdapter(input)).driver);
        }),
        hasRetiredWriter: (input) =>
          Ref.get(sessions).pipe(
            Effect.map((entries) => {
              const entry = entries.get(sessionKey(input.providerSessionId));
              return (
                entry !== undefined && retirements.retiredWriter(entry.runtime, input.threadId)
              );
            }),
          ),
        awaitThreadRetirement: Effect.fn("ProviderSessionManager.awaitThreadRetirement")(
          function* (input) {
            const destinationKey = yield* readDestinationKey(input.instanceId);
            yield* RetirementAdmission.awaitWriterRetirements(
              [
                ...retirements.pendingClosures(input.threadId),
                ...retirements.pendingConversation(input.threadId, destinationKey),
              ],
              UNLOAD_THREAD_TIMEOUT_MS,
            );
          },
        ),
        refusesNewConversations: Effect.fnUntraced(function* (providerSessionId) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
          return yield* entry?.runtime.refusesNewConversations ?? Effect.succeed(false);
        }),
        captureThreadRetirement: (binding) =>
          Effect.sync(() => recoveryRetirements.capture(binding)),
        proveThreadWriterAbsent: (input) =>
          Ref.get(sessions).pipe(
            Effect.map((entries) => {
              const entry = entries.get(sessionKey(input.providerSessionId));
              if (input.startsNewConversation === true)
                return (
                  !retirements.pendingForThread(input.threadId) &&
                  entry?.attachedThreadIds.has(input.threadId) !== true
                );
              return writerPresence.provablyAbsent({
                threadId: input.threadId,
                runtimeGeneration: input.runtimeGeneration,
                retirementPending: retirements.pendingFor(input),
                runtime: entry?.runtime,
              });
            }),
          ),
        canProveThreadTransfer: (input) =>
          Ref.get(sessions).pipe(
            Effect.flatMap((entries) => {
              const entry = entries.get(sessionKey(input.providerSessionId));
              return entry?.attachedThreadIds.has(input.threadId) === true
                ? TransferPreflight.transferObstacle(entry, input.threadId).pipe(
                    Effect.map((obstacle) => obstacle === undefined),
                  )
                : Effect.succeed(true);
            }),
          ),
        captureCurrentThreadRuntimeStop,
        reconcileThreadBindingPublication,
        readCurrentThreadRuntimeAttachment,
        observeThreadActivity,
        isMcpCallerAttached: (input) =>
          Ref.get(sessions).pipe(
            Effect.map((entries) => {
              const entry = entries.get(sessionKey(input.providerSessionId));
              return (
                entry !== undefined &&
                !entry.failureOwnership.failed &&
                entry.runtime.instanceId === input.providerInstanceId &&
                entry.attachedThreadIds.has(input.threadId) &&
                entry.mcpCredentialIdByThread.get(input.threadId) === input.mcpCredentialId
              );
            }),
          ),
        open: (input) => {
          // Jones: a scope registered for sign-out starts closing if the open fails before going live.
          const opening: { scope: Scope.Closeable | undefined } = { scope: undefined };
          return sessionOpen
            .withLock(
              input.providerSessionId,
              Effect.gen(function* () {
                const openScope = yield* Effect.scope;
                const holdOpen = ({ openScopes }: LiveSessionEntry) =>
                  Effect.acquireRelease(
                    Effect.sync(() => openScopes.add(openScope)),
                    () => Effect.sync(() => openScopes.delete(openScope)),
                  );
                if (input.revalidateStartAdmission === undefined)
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: input.providerSessionId,
                    cause: "Original admission is required before managed session use.",
                  });
                // Read-only and first: admission and retirement checks resolve the
                // workspace too, and would report a deleted folder as a generic open failure.
                const cwd = input.runtimePolicy.cwd;
                if (cwd !== null) {
                  const workspaceIsDirectory = yield* fileSystem.stat(cwd).pipe(
                    Effect.map((stat) => stat.type === "Directory"),
                    Effect.catch((error) =>
                      Effect.succeed(
                        isNetworkPath(cwd)
                          ? error.reason._tag !== "NotFound"
                          : !isUnreachableFolder(error),
                      ),
                    ),
                  );
                  if (!workspaceIsDirectory) {
                    return yield* new ProviderWorkspaceMissingError({
                      threadId: input.threadId,
                      cwd,
                    });
                  }
                }
                yield* input.revalidateStartAdmission.pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderSessionOpenError({
                        instanceId: input.modelSelection.instanceId,
                        providerSessionId: input.providerSessionId,
                        cause,
                      }),
                  ),
                );
                yield* assertRetirementClear({
                  ...input,
                  instanceId: input.modelSelection.instanceId,
                  source: (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId))
                    ?.runtime,
                });
                const key = sessionKey(input.providerSessionId);
                const target = {
                  providerSessionId: input.providerSessionId,
                  instanceId: input.modelSelection.instanceId,
                  expectedDriver: input.expectedDriver,
                };
                let live = (yield* Ref.get(sessions)).get(key);
                if (live !== undefined) {
                  yield* checkDriver(target, live.runtime.driver);
                  yield* releaseForLinkedEnvironments(live);
                  live = (yield* Ref.get(sessions)).get(key);
                }
                if (
                  live?.runtime.releaseOnNetworkChange &&
                  live.runtime.instanceId === target.instanceId
                ) {
                  const now = yield* internetAddress;
                  const last = live.internetAddressByThread.get(input.threadId) ?? now;
                  const dead = now && last !== now && !(yield* areOnNetworkCards(last, now));
                  if (dead && (yield* live.runtime.releaseOnNetworkChange)) {
                    yield* dropIdleConnection(live, input.threadId);
                    live = (yield* Ref.get(sessions)).get(key);
                  }
                  // A session that is kept waits this once, then has a new connection.
                  live?.internetAddressByThread.set(input.threadId, dead ? now : last);
                }
                if (
                  live?.runtime.programReplaced &&
                  live.runtime.instanceId === target.instanceId &&
                  (yield* live.runtime.programReplaced)
                ) {
                  // Read again: a turn or activity can have changed the entry during the file check.
                  const latest = (yield* Ref.get(sessions)).get(key);
                  const openedElsewhere = [...(latest?.openScopes ?? [])].some(
                    (scope) => scope !== openScope,
                  );
                  if (
                    latest?.runtime === live.runtime &&
                    latest.idleFiber !== null &&
                    !openedElsewhere
                  ) {
                    yield* releaseIfStillIdle({
                      providerSessionId: input.providerSessionId,
                      idleFiber: latest.idleFiber,
                      onlyIfRuntime: live.runtime,
                      once: true,
                    });
                  }
                  live = (yield* Ref.get(sessions)).get(key);
                }
                // An exclusive runtime can capture its launch directory for later native restarts.
                // Shared sessions may legitimately serve threads in different directories.
                const workspaceChanged =
                  live !== undefined &&
                  live.runtime.instanceId === target.instanceId &&
                  !live.supportsMultipleProviderThreads &&
                  live.attachedThreadIds.has(input.threadId) &&
                  live.openedCwd !== cwd;
                if (
                  live &&
                  (workspaceChanged ||
                    (live.superseded && (yield* Deferred.isDone(live.superseded))))
                ) {
                  // Pins such as a listening dev server must not keep a new turn on a stale catalog or directory.
                  yield* releaseEntry({
                    providerSessionId: input.providerSessionId,
                    reason: "manual_shutdown",
                    detail: workspaceChanged
                      ? "The thread's working directory changed."
                      : `Provider instance ${live.runtime.instanceId} was reconfigured.`,
                    keepIfBusyOtherThan: { providerThreadIds: [], throughRunOrdinal: 0 },
                    onlyIfRuntime: live.runtime,
                  });
                  if (workspaceChanged && (yield* Ref.get(sessions)).has(key)) {
                    return yield* new ProviderSessionOpenError({
                      instanceId: target.instanceId,
                      providerSessionId: target.providerSessionId,
                      cause:
                        "The session is still busy in the previous working directory. Retry when the turn finishes.",
                    });
                  }
                }
                const existing = (yield* Ref.get(sessions)).get(key);
                let expectedRuntime = existing?.runtime;
                const beforeOpen = Effect.gen(function* () {
                  yield* input.revalidateStartAdmission!;
                  if ((yield* Ref.get(sessions)).get(key)?.runtime !== expectedRuntime)
                    return yield* new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause: "The captured native session changed before opening.",
                    });
                  yield* assertRetirementClear({
                    ...input,
                    instanceId: input.modelSelection.instanceId,
                    source: existing?.runtime,
                  });
                  yield* NativeProvider.revalidateNativeProviderGuard(input.nativeCreationGuard, {
                    threadId: input.threadId,
                    cwd: input.runtimePolicy.cwd,
                  });
                  // Jones: conversation bindings and lifecycle-owned checkouts recheck
                  // the thread's exact checkout (or conversation) assignment around the
                  // native workspace transition; ordinary checkouts select out.
                  const checkOpen = Effect.gen(function* () {
                    const thread = yield* projectionStore.findThread(input.threadId);
                    if (
                      thread === null ||
                      thread.deletedAt !== null ||
                      (thread.worktreePath !== input.runtimePolicy.cwd &&
                        !(
                          thread.worktreePath === null &&
                          Option.isSome(conversationPolicy) &&
                          (yield* conversationPolicy.value.acceptsCwd(
                            input.threadId,
                            input.runtimePolicy.cwd,
                          ))
                        ))
                    )
                      return yield* new ProviderSessionOpenError({
                        instanceId: input.modelSelection.instanceId,
                        providerSessionId: input.providerSessionId,
                        cause: "The native checkout assignment changed before opening.",
                      });
                    yield* NativeProvider.revalidateNativeProviderGuard(input.nativeCreationGuard, {
                      threadId: input.threadId,
                      cwd: input.runtimePolicy.cwd,
                    });
                  });
                  yield* beforeSessionUse(
                    input.threadId,
                    input.providerSessionId,
                    checkOpen,
                    input.runtimePolicy.cwd,
                  );
                });
                yield* beforeOpen.pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderSessionOpenError({
                        instanceId: input.modelSelection.instanceId,
                        providerSessionId: input.providerSessionId,
                        cause,
                      }),
                  ),
                );
                if (existing !== undefined) {
                  if (existing.runtime.instanceId !== input.modelSelection.instanceId)
                    return yield* new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause: "The requested session id belongs to another runtime instance.",
                    });
                  yield* input.revalidateStartAdmission.pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderSessionOpenError({
                          instanceId: input.modelSelection.instanceId,
                          providerSessionId: input.providerSessionId,
                          cause,
                        }),
                    ),
                  );
                  const attached = existing.attachedThreadIds.has(input.threadId);
                  if (!attached && !existing.supportsMultipleProviderThreads) {
                    return yield* new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause: `Provider ${existing.runtime.driver} does not support attaching multiple app threads to one session.`,
                    });
                  }
                  const attachedEntry = Ref.get(sessions).pipe(
                    Effect.map((current) => current.get(key)),
                  );
                  yield* runtimeUseGuard
                    .withRuntimeOperation(
                      existing.runtime,
                      runtimeUseGuard.withAttachment(
                        existing.runtime,
                        input.threadId,
                        input.runtimePolicy.cwd,
                        Effect.gen(function* () {
                          if (!attached) yield* agentScope.clear(input.threadId);
                          yield* ensureThreadAttached({
                            providerSessionId: input.providerSessionId,
                            threadId: input.threadId,
                            providerInstanceId: existing.runtime.instanceId,
                            onlyIfRuntime: existing.runtime,
                          });
                          yield* touchActivity(input.providerSessionId);
                        }),
                      ),
                    )
                    .pipe(
                      Effect.catchTags({
                        RuntimeUseError: (cause) =>
                          Effect.fail(
                            new ProviderSessionOpenError({
                              instanceId: input.modelSelection.instanceId,
                              providerSessionId: input.providerSessionId,
                              cause,
                            }),
                          ),
                        ProviderSessionLookupError: (cause) =>
                          attachedEntry.pipe(
                            Effect.flatMap((entry) =>
                              entry === undefined ? Effect.void : Effect.fail(cause),
                            ),
                          ),
                      }),
                    );
                  const held = yield* attachedEntry;
                  if (held !== undefined) {
                    yield* holdOpen(held);
                    return existing.exposedRuntime;
                  }
                  // Released before the attach could hold it: open a fresh session instead.
                  expectedRuntime = undefined;
                }

                const adapter = yield* lookupAdapter(target);
                yield* checkDriver(target, adapter.driver);
                const credentialOwner = {
                  instanceId: adapter.instanceId,
                  credentialBinding: adapter.credentialBinding,
                };
                const openedWithLinkedEnvironments = yield* readLinkedEnvironments;
                const prepared = yield* prepareMcpSession(
                  input.threadId,
                  input.modelSelection.instanceId,
                );
                const mcpCredentialId = prepared.mcpCredentialId;
                let reservationDropped = mcpCredentialId === undefined;
                const dropReservation = Effect.sync(() => {
                  if (!reservationDropped && mcpCredentialId !== undefined) {
                    reservationDropped = true;
                    dropMcpCredentialReservation(input.threadId, mcpCredentialId);
                  }
                });
                const clearPreparedMcp = dropReservation.pipe(
                  Effect.andThen(
                    prepared.issued
                      ? clearMcpSession(input.threadId, mcpCredentialId)
                      : Effect.void,
                  ),
                );
                const sessionScope = yield* Scope.make();
                // Jones: owned before native startup, so sign-out can join every teardown of it.
                opening.scope = sessionScope;
                yield* scopeClosures
                  .register(sessionScope, credentialOwner, input.providerSessionId)
                  .pipe(Effect.onError(() => clearPreparedMcp));
                // Keep port discovery scanning while any provider session is open, including ACP/Muse.
                if (Option.isSome(portDiscovery)) {
                  const releaseAgent = portDiscovery.value.trackAgent();
                  yield* Scope.addFinalizer(sessionScope, Effect.sync(releaseAgent));
                }
                // Signal after the adapter's finalizers so the pump can ingest shutdown events.
                const sessionClosed = yield* Deferred.make<void>();
                yield* Scope.addFinalizer(sessionScope, Deferred.done(sessionClosed, Exit.void));
                const runtimeOwner: {
                  runtime: ProviderAdapterSessionRuntime | undefined;
                  active: boolean;
                } = {
                  runtime: undefined,
                  active: true,
                };
                lifecycleOwners.set(sessionScope, runtimeOwner);
                const viewedIdlePolicy = adapter.viewedIdlePolicy?.();
                const requestIdleRelease =
                  adapter.requiresInstallationWhileRunning || adapter.superseded !== undefined
                    ? yield* Deferred.make<void>()
                    : undefined;
                const superseded =
                  adapter.superseded === undefined ? undefined : yield* Deferred.make<void>();
                if (requestIdleRelease && adapter.superseded && superseded) {
                  // A model-list edit lets the running turn finish, then reopens on the new catalog.
                  yield* adapter.superseded.pipe(
                    Effect.andThen(Deferred.succeed(superseded, undefined)),
                    Effect.andThen(Deferred.succeed(requestIdleRelease, undefined)),
                    Effect.forkIn(sessionScope),
                  );
                }
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    runtimeOwner.active = false;
                  }),
                ).pipe(Effect.provideService(Scope.Scope, sessionScope));
                const runtime = yield* DutyRelease.withRegisteredOpen(
                  workspaceDuty.hold(cwd, "session", input.providerSessionId).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderSessionOpenError({
                          instanceId: input.modelSelection.instanceId,
                          providerSessionId: input.providerSessionId,
                          cause,
                        }),
                    ),
                  ),
                  (releaseWorkspaceDuty) => {
                    dutyRelease.register(sessionScope, releaseWorkspaceDuty);
                    return installationGate
                      .execute(
                        input.modelSelection.instanceId,
                        beforeOpen.pipe(
                          Effect.andThen(agentScope.clear(input.threadId)),
                          Effect.andThen(scopeClosures.beginStartup(sessionScope)),
                          Effect.andThen(
                            adapter.openSession({
                              threadId: input.threadId,
                              providerSessionId: input.providerSessionId,
                              modelSelection: input.modelSelection,
                              runtimePolicy: input.runtimePolicy,
                              initialTurnAllowsPromptSuggestions:
                                input.initialTurnAllowsPromptSuggestions === true,
                              promptSuggestions: promptSuggestionsEnabled,
                              backgroundCompaction: backgroundCompactionEnabled,
                              runtimeLifecycle: makeRuntimeLifecycle(
                                input.providerSessionId,
                                input.modelSelection.instanceId,
                                adapter.driver,
                                sessionScope,
                                runtimeOwner,
                                releaseWorkspaceDuty,
                              ),
                              ...(input.nativeCreationGuard === undefined
                                ? {}
                                : {
                                    nativeCreationGuard: input.nativeCreationGuard,
                                  }),
                              ...(input.resumeFromSession === undefined
                                ? {}
                                : { resumeFromSession: input.resumeFromSession }),
                              ...(input.initialNativeThreadId === undefined
                                ? {}
                                : { initialNativeThreadId: input.initialNativeThreadId }),
                              ...(input.requireExistingSession === true
                                ? { requireExistingSession: true }
                                : {}),
                              ...(input.initialProviderItemIdentityVersion === undefined
                                ? {}
                                : {
                                    initialProviderItemIdentityVersion:
                                      input.initialProviderItemIdentityVersion,
                                  }),
                            }),
                          ),
                        ),
                        requestIdleRelease && adapter.requiresInstallationWhileRunning
                          ? { scope: sessionScope, requestIdleRelease, closed: sessionClosed }
                          : undefined,
                      )
                      .pipe(
                        (effect) =>
                          runtimeUseGuard.guardOpen(
                            {
                              threadId: input.threadId,
                              providerSessionId: input.providerSessionId,
                              instanceId: input.modelSelection.instanceId,
                              cwd: input.runtimePolicy.cwd,
                            },
                            adapter.driver,
                            effect,
                          ),
                        Effect.provideService(
                          StartAdmission.CurrentRevalidation,
                          input.revalidateStartAdmission,
                        ),
                        Effect.provideService(
                          OpenDutyClaim,
                          workspaceDuty.openClaim(releaseWorkspaceDuty),
                        ),
                        Effect.provideService(Scope.Scope, sessionScope),
                        Effect.tap((opened) =>
                          Effect.gen(function* () {
                            yield* input.revalidateStartAdmission!;
                            if (
                              opened.instanceId !== input.modelSelection.instanceId ||
                              opened.providerSessionId !== input.providerSessionId ||
                              opened.driver !== adapter.driver
                            )
                              return yield* new ProviderRuntimeBindingError({
                                driver: adapter.driver,
                                detail:
                                  "The opened runtime does not match the captured provider instance and session.",
                              });
                          }),
                        ),
                        Effect.mapError(
                          (cause) =>
                            new ProviderSessionOpenError({
                              instanceId: input.modelSelection.instanceId,
                              providerSessionId: input.providerSessionId,
                              cause,
                            }),
                        ),
                        withMetrics({
                          counter: providerSessionsTotal,
                          attributes: { provider: adapter.driver, operation: "open" },
                        }),
                      );
                  },
                  () =>
                    Effect.gen(function* () {
                      retirements.retain({
                        source: sessionScope,
                        scope: sessionScope,
                        providerSessionId: input.providerSessionId,
                        threadIds: new Set([input.threadId]),
                        kind: "opening",
                        sessionWide: true,
                        bindings: [],
                      });
                      yield* clearPreparedMcp.pipe(
                        Effect.ensuring(
                          closeScopeWithin(sessionScope, {
                            providerSessionId: input.providerSessionId,
                            reason: "open_failed",
                          }),
                        ),
                      );
                    }),
                );
                const eventSubscribers = yield* Ref.make<
                  ReadonlyMap<number, ProviderSessionEventSubscriber>
                >(new Map());
                runtimeOwner.runtime = runtime;
                writerPresence.attach(runtime, input.threadId);
                const preparingCompactions = yield* Ref.make(0);
                const readyCompactions = yield* Ref.make<ReadonlySet<string>>(new Set());
                const exposedRuntime = decorateRuntime(
                  runtime,
                  eventSubscribers,
                  preparingCompactions,
                  readyCompactions,
                );
                const entry: LiveSessionEntry = {
                  backgroundTaskRuns: makeBackgroundTaskRuns(),
                  openedCwd: cwd,
                  credentialOwner,
                  eventPumpSettled: yield* Deferred.make<void>(),
                  failureOwnership: { permit: yield* Semaphore.make(1), failed: false },
                  attachedThreadIds: new Set([input.threadId]),
                  completedThreadTransfers: new Map(),
                  loadedProviderThreadKeyByThread: new Map(),
                  openedWithLinkedEnvironments,
                  linkedEnvironmentsByThread: new Map(),
                  mcpCredentialIdByThread:
                    mcpCredentialId === undefined
                      ? new Map()
                      : new Map([[input.threadId, mcpCredentialId]]),
                  supportsMultipleProviderThreads:
                    runtime.providerSession.capabilities.sessions
                      .supportsMultipleProviderThreadsPerSession,
                  viewedIdlePolicy,
                  runtime,
                  exposedRuntime,
                  eventSubscribers,
                  preparingCompactions,
                  readyCompactions,
                  requestEventPermit: yield* Semaphore.make(1),
                  scope: sessionScope,
                  openGeneration: yield* Ref.updateAndGet(openGenerations, (last) => last + 1),
                  requestIdleRelease,
                  superseded,
                  busyTurns: new Set(),
                  idleFiber: null,
                  pinnedSinceMs: null,
                  idleThreadUnloads: new Map(),
                  internetAddressByThread: new Map(),
                  openScopes: new Set(),
                };
                yield* sessionStatus
                  .withLock(
                    input.providerSessionId,
                    Ref.update(sessions, (current) => {
                      const updated = new Map(current);
                      updated.set(key, entry);
                      latestOpenGeneration.set(key, entry.openGeneration);
                      return updated;
                    }),
                  )
                  .pipe(
                    // Jones: live and listed together, so sign-out sees it as opening or live.
                    Effect.andThen(scopeClosures.markLive(sessionScope)),
                    Effect.andThen(
                      Effect.sync(() => {
                        opening.scope = undefined;
                      }),
                    ),
                    Effect.uninterruptible,
                  );
                yield* dropReservation;
                // Deletion plans and commits under this lock: it either sees this attachment and
                // detaches it, or committed first and this open must not outlive the thread.
                const attachedSession = yield* withActivityError(
                  input.providerSessionId,
                  threadCommands.withLock(
                    input.threadId,
                    Effect.gen(function* () {
                      const thread = yield* projectionStore.findThread(input.threadId);
                      if (thread !== null && thread.deletedAt !== null) {
                        return yield* new ProviderSessionOpenError({
                          instanceId: runtime.instanceId,
                          providerSessionId: input.providerSessionId,
                          cause: `Thread ${input.threadId} was deleted while its session opened.`,
                        });
                      }
                      const snapshot = runtime.providerSession;
                      yield* writeProviderSessionEvents({
                        runtime,
                        threadIds: [input.threadId],
                        type: "provider-session.attached",
                        payload: snapshot,
                      });
                      return snapshot;
                    }),
                  ),
                ).pipe(
                  // Release on interruption too; no event pump or idle timer exists to clean up yet.
                  Effect.onError((cause) =>
                    releaseEntry(
                      Cause.hasInterruptsOnly(cause)
                        ? {
                            providerSessionId: input.providerSessionId,
                            reason: "manual_shutdown",
                            detail: "The provider session start was interrupted.",
                          }
                        : {
                            providerSessionId: input.providerSessionId,
                            reason: "runtime_error",
                            detail: "Failed to persist the provider-session attachment.",
                          },
                    ).pipe(logReleaseFailure(input.providerSessionId)),
                  ),
                );
                yield* startEventPump(entry, sessionClosed, attachedSession);
                if (adapter.retired !== undefined) {
                  yield* releaseWhenRetired(entry, adapter.retired, sessionClosed);
                }
                yield* scheduleIdleRelease(input.providerSessionId);
                yield* observeResidency("opened");
                if (runtime.releaseOnNetworkChange)
                  entry.internetAddressByThread.set(input.threadId, yield* internetAddress);
                yield* holdOpen(entry);
                return exposedRuntime;
              }).pipe(
                Effect.onError(() =>
                  opening.scope === undefined
                    ? Effect.void
                    : scopeClosures.start(opening.scope, closeManagedScope(opening.scope)),
                ),
                (effect) =>
                  withSessionInvocation(
                    input.threadId,
                    input.providerSessionId,
                    effect,
                    (cause) =>
                      new ProviderSessionActivityError({
                        providerSessionId: input.providerSessionId,
                        cause,
                      }),
                  ),
              ),
            )
            .pipe((effect) =>
              runtimeUseGuard
                .withWorkspace(
                  {
                    threadId: input.threadId,
                    providerSessionId: input.providerSessionId,
                    instanceId: input.modelSelection.instanceId,
                    cwd: input.runtimePolicy.cwd,
                  },
                  effect,
                )
                .pipe(
                  Effect.mapError((cause) =>
                    isRuntimeUseError(cause)
                      ? new ProviderSessionOpenError({
                          instanceId: input.modelSelection.instanceId,
                          providerSessionId: input.providerSessionId,
                          cause,
                        })
                      : cause,
                  ),
                ),
            );
        },
        isLive: (providerSessionId) =>
          Ref.get(sessions).pipe(
            Effect.map((current) => current.has(sessionKey(providerSessionId))),
          ),
        get: Effect.fn("ProviderSessionManager.get")(
          function* (providerSessionId, options) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (entry === undefined) {
              return Option.none<ProviderAdapter.ProviderAdapterSessionRuntime>();
            }
            if (options?.controlScope !== undefined) {
              yield* Effect.acquireRelease(entry.requestEventPermit.take(1), () =>
                entry.requestEventPermit.release(1),
              ).pipe(Scope.provide(options.controlScope));
              const current = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
              if (current?.runtime !== entry.runtime || entry.failureOwnership.failed)
                return Option.none<ProviderAdapter.ProviderAdapterSessionRuntime>();
            }
            if (options?.touchActivity !== false) yield* touchActivity(providerSessionId);
            return Option.some(entry.exposedRuntime);
          },
          (effect, providerSessionId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionLookupError({
                    providerSessionId,
                    cause,
                  }),
              ),
            ),
        ),
        settleHandoff: Effect.fn("ProviderSessionManager.settleHandoff")(function* <E, R>(
          input: HandoffSettlementInput<E, R>,
        ) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(input.runtime.providerSessionId));
          if (entry?.exposedRuntime !== input.runtime) return;
          yield* entry.failureOwnership.permit.withPermits(1)(
            Effect.gen(function* () {
              if (entry.failureOwnership.failed) return;
              const context = yield* projectionStore.getRunningTurnContext(input.threadId).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderSessionLookupError({
                      providerSessionId: input.runtime.providerSessionId,
                      cause,
                    }),
                ),
              );
              if (
                context.providerThread?.id !== input.providerThreadId ||
                context.providerThread.providerSessionId !== input.runtime.providerSessionId ||
                context.providerTurn?.id !== input.providerTurnId ||
                context.providerTurn.status !== "running" ||
                context.providerTurn.runAttemptId === null ||
                context.providerTurn.providerThreadId !== input.providerThreadId ||
                context.providerTurn.runAttemptId !== context.run?.activeAttemptId ||
                context.run?.status !== "running"
              )
                return;
              // Outcome admission and durable settlement share this runtime/attempt gate.
              yield* input.settle;
            }),
          );
        }),
        close: (providerSessionId) =>
          releaseEntry({ providerSessionId, reason: "manual_shutdown" }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionCloseError({
                  providerSessionId,
                  cause,
                }),
            ),
          ),
        closeInstance: Effect.fn("ProviderSessionManager.closeInstance")(
          function* (instanceId, options) {
            const match = { instanceId, credentialBinding: options?.credentialBinding };
            const releaseLive = Effect.gen(function* () {
              const active = [...(yield* Ref.get(sessions)).values()].filter((entry) =>
                options?.awaitRetirement
                  ? matchesProviderSessionCredentials(entry.credentialOwner, match)
                  : entry.runtime.instanceId === instanceId,
              );
              const outcomes = yield* Effect.forEach(
                active,
                (entry) =>
                  releaseEntry({
                    providerSessionId: entry.runtime.providerSessionId,
                    onlyIfRuntime: entry.runtime,
                    reason: "manual_shutdown",
                    detail: `Provider instance ${instanceId} logged out.`,
                  }).pipe(Effect.exit),
                { concurrency: "unbounded" },
              );
              const failure = outcomes.find(Exit.isFailure);
              if (failure !== undefined && Exit.isFailure(failure)) {
                return yield* Effect.failCause(failure.cause);
              }
            });
            if (!options?.awaitRetirement) return yield* releaseLive;
            // Jones: joins closes by the owner captured before native startup, not the live registry.
            yield* scopeClosures.retire(match, releaseLive, isLiveScope);
          },
          (effect, instanceId) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.fail(
                  new ProviderSessionCloseError({
                    providerSessionId: ProviderSessionId.make(
                      `provider-session:provider-instance:${instanceId}`,
                    ),
                    cause,
                  }),
                ),
              ),
            ),
        ),
        // A disconnected release caller must not strand a live session record
        // after the entry has left the map. close() keeps its bounded retirement join.
        release: (input) => Effect.uninterruptible(releaseEntry(input)),
        holdForTurnStart: Effect.fn("ProviderSessionManager.holdForTurnStart")(function* <A, E, R>(
          input: {
            readonly providerSessionId: ProviderSessionId;
            readonly providerThreadId: ProviderThreadId;
            readonly runOrdinal: number;
          },
          effect: Effect.Effect<A, E, R>,
        ): Effect.fn.Return<A, E, R> {
          return yield* Effect.acquireUseRelease(
            Effect.gen(function* () {
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              if (entry === undefined) return undefined;
              const marked = yield* markBusy(
                input.providerSessionId,
                busyTurnKey(input.providerThreadId, input.runOrdinal),
                entry.runtime,
              );
              // Jones: idle marking is scoped to the runtime this hold marked busy.
              return marked ? entry.runtime : undefined;
            }).pipe(Effect.orElseSucceed(() => undefined)),
            () => effect,
            (runtime) =>
              runtime !== undefined
                ? markIdle(
                    input.providerSessionId,
                    input.providerThreadId,
                    input.runOrdinal,
                    runtime,
                  ).pipe(Effect.ignore)
                : Effect.void,
          );
        }),
        releaseUnlessBusy: Effect.fn("ProviderSessionManager.releaseUnlessBusy")(function* (input) {
          const key = sessionKey(input.providerSessionId);
          const before = (yield* Ref.get(sessions)).get(key);
          yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: input.reason,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            keepIfBusyOtherThan: {
              providerThreadIds: input.ownProviderThreadIds,
              throughRunOrdinal: input.throughRunOrdinal,
            },
            ...(input.keepIf === undefined ? {} : { keepIf: input.keepIf }),
            ...(input.retireProcess === undefined ? {} : { retireProcess: input.retireProcess }),
          });
          // Scope, not presence: open can install a replacement under the same id meanwhile, and
          // a kept entry is rewritten with the same scope.
          const released =
            before !== undefined && (yield* Ref.get(sessions)).get(key)?.scope !== before.scope;
          // The stopped turn's markBusy cancelled the idle timer and its markIdle may never come.
          if (!released) yield* scheduleIdleReleaseInternal(input.providerSessionId);
          return released;
        }),
        otherWorkingThreads: Effect.fn("ProviderSessionManager.otherWorkingThreads")(
          function* (input) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            if (entry === undefined || !entry.supportsMultipleProviderThreads) return [];
            return yield* Effect.filter(
              [...entry.attachedThreadIds].filter((threadId) => threadId !== input.threadId),
              (threadId) =>
                // Runs, not the shell's activeRunId: the shell omits silent runs such as idle
                // compaction. Background work outlives its run and still needs the process.
                Effect.zipWith(
                  projectionStore.getThreadRecords(threadId, ["runs"], {
                    runStatuses: WORKING_RUN_STATUSES,
                  }),
                  projectionStore.getThreadShell(threadId),
                  ({ runs }, shell) =>
                    runs.length > 0 || (shell?.pendingBackgroundTasks?.length ?? 0) > 0,
                ).pipe(
                  // An unreadable thread may still be working; never kill it unseen.
                  Effect.orElseSucceed(() => true),
                ),
            );
          },
        ),
        detach: Effect.fn("ProviderSessionManager.detach")(
          function* (input) {
            const key = sessionKey(input.providerSessionId);
            const currentEntry = (yield* Ref.get(sessions)).get(key);
            const handoff = input.handoffProviderThread;
            const staleHandoff = () =>
              new ProviderSessionLookupError({
                providerSessionId: input.providerSessionId,
                cause: "The captured provider session or handoff binding changed before release.",
              });
            if (input.requireWriterRetirement === true) {
              yield* detachForTransfer(input);
              return;
            }
            // Jones: a switch accepted for an earlier agent never controls the one that replaced it
            // on this session.
            const originals = yield* CurrentTransferSource;
            const leavesNewerAgent = Effect.gen(function* () {
              const entry = (yield* Ref.get(sessions)).get(key);
              if (originals === undefined || !entry?.attachedThreadIds.has(input.threadId))
                return false;
              const threads = yield* projectionStore
                .getThreadRecords(input.threadId, ["providerThreads"])
                .pipe(Effect.option);
              if (
                Option.isNone(threads) ||
                !transferSourceReplaced(
                  originals,
                  selectTransferBindings(input, entry.runtime, threads.value.providerThreads)
                    .bindings,
                )
              )
                return false;
              transferRefusals.retain(entry.runtime, input.threadId);
              yield* Effect.logInfo("orchestration-v2.driver-session.detach-source-replaced", {
                providerSessionId: input.providerSessionId,
                threadId: input.threadId,
              });
              return true;
            });
            if (yield* leavesNewerAgent) return;
            if (currentEntry !== undefined) {
              const projection = yield* projectionStore
                .getThreadRecords(input.threadId, ["runs", "providerThreads"])
                .pipe(Effect.option);
              const sourceMetadata = yield* readMetadata(currentEntry.runtime.instanceId);
              const destinationMetadata = Option.isNone(projection)
                ? undefined
                : yield* readMetadata(AccountTransfer.accountTransferDestination(projection.value));
              const selected = Option.isNone(projection)
                ? undefined
                : selectTransferBindings(
                    input,
                    currentEntry.runtime,
                    projection.value.providerThreads,
                  );
              const loadedKey = currentEntry.loadedProviderThreadKeyByThread.get(input.threadId);
              const expectedBindings =
                selected?.complete === true &&
                (selected.providerThreads.some((thread) => isLoadKeyFor(loadedKey, thread)) ||
                  (loadedKey === undefined &&
                    AccountTransfer.matchesCapturedWriters(
                      currentEntry.runtime,
                      selected.bindings,
                      selected.bindings,
                    )))
                  ? selected.bindings
                  : undefined;
              const decision = AccountTransfer.decideAccountTransfer({
                optedIn: input.retireOnAccountTransfer === true,
                revokeMcpCredential: input.revokeMcpCredential === true,
                projection: Option.getOrUndefined(projection),
                sourceInstanceId: currentEntry.runtime.instanceId,
                sourceDriver: currentEntry.runtime.driver,
                supportsRetirement: currentEntry.runtime.retireThreadForTransfer !== undefined,
                attached: currentEntry.attachedThreadIds.has(input.threadId),
                loadedKey,
                complete: selected?.complete === true,
                sourceMetadata,
                destinationMetadata,
              });
              if (
                decision.type === "prove" &&
                (yield* detachForTransfer(input, {
                  source: currentEntry,
                  expectedLoadedKey: decision.loadedKey,
                  expectedBindings,
                  conversationKey: decision.conversationKey,
                }).pipe(
                  Effect.catchIf(
                    (error) =>
                      TransferPreflight.findTransferRefusal(error)?.reason === "source_replaced",
                    () => Effect.succeed(true),
                  ),
                ))
              )
                return;
            }
            let detachedProviderThreads: ReadonlyArray<OrchestrationV2ProviderThread> = [];
            if (
              currentEntry !== undefined &&
              (currentEntry.supportsMultipleProviderThreads ||
                (input.detail === WorkspaceInterrupt.WORKSPACE_CHANGED_REASON &&
                  (yield* WorkspaceInterrupt.hasPendingDelegatedNotice(
                    projectionStore,
                    input.threadId,
                  ))))
            ) {
              const projection = yield* Effect.option(
                projectionStore.getThreadRecords(
                  input.threadId,
                  ["providerThreads", "providerTurns"],
                  { runningProviderTurnsOnly: true },
                ),
              );
              if (Option.isSome(projection)) {
                const sessionProviderThreads = projection.value.providerThreads.filter(
                  (thread) => thread.providerSessionId === input.providerSessionId,
                );
                // Interrupt only this owner; unload orphaned native children later
                // under each child's attachment lock and live-attachment check.
                const providerThreads = new Map(
                  sessionProviderThreads
                    .filter(
                      (thread) =>
                        thread.appThreadId === null || thread.appThreadId === input.threadId,
                    )
                    .map((thread) => [thread.id, thread] as const),
                );
                detachedProviderThreads = sessionProviderThreads;
                const activeTurns = projection.value.providerTurns.filter(
                  (turn) => turn.status === "running" && providerThreads.has(turn.providerThreadId),
                );
                if (handoff === undefined)
                  yield* Effect.forEach(
                    activeTurns,
                    (turn) =>
                      currentEntry.exposedRuntime
                        .interruptTurn({
                          providerThread: providerThreads.get(turn.providerThreadId)!,
                          providerTurnId: turn.id,
                        })
                        .pipe(
                          Effect.catchCause((cause) =>
                            Effect.logWarning(
                              "orchestration-v2.driver-session.detach-interrupt-failed",
                              {
                                providerSessionId: input.providerSessionId,
                                threadId: input.threadId,
                                providerTurnId: turn.id,
                                cause,
                              },
                            ),
                          ),
                        ),
                    { concurrency: 1, discard: true },
                  );
              }
            }
            // Detaching ends the gateway routes this attachment's credential holds, even when a
            // shared provider keeps it. A detach of an attachment already gone touches nothing, so
            // a replacement keeps its route. It runs with the removal, uninterruptibly, because a
            // retry finds no attachment left to revoke.
            const revokeDetached = (
              result: Option.Option<{ readonly mcpCredentialId: string | undefined }>,
            ) => {
              const credential = Option.getOrUndefined(result)?.mcpCredentialId;
              return Option.isSome(mcpGateway) && credential !== undefined
                ? mcpGateway.value.revokeCredential(credential)
                : Effect.void;
            };
            const detachAttachment = Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (
                entry === undefined ||
                !entry.attachedThreadIds.has(input.threadId) ||
                (handoff !== undefined &&
                  (entry.runtime !== currentEntry?.runtime || entry.scope !== currentEntry.scope))
              ) {
                return [
                  Option.none<{
                    readonly entry: LiveSessionEntry;
                    readonly idleUnloadFibers: ReadonlyArray<Fiber.Fiber<void, never>>;
                    readonly mcpCredentialId: string | undefined;
                  }>(),
                  current,
                ] as const;
              }
              const attachedThreadIds = new Set(entry.attachedThreadIds);
              attachedThreadIds.delete(input.threadId);
              entry.internetAddressByThread.delete(input.threadId);
              const loadedProviderThreadKeyByThread = new Map(
                entry.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              const linkedEnvironmentsByThread = new Map(entry.linkedEnvironmentsByThread);
              linkedEnvironmentsByThread.delete(input.threadId);
              const mcpCredentialIdByThread =
                input.revokeMcpCredential === true
                  ? (() => {
                      const pruned = new Map(entry.mcpCredentialIdByThread);
                      pruned.delete(input.threadId);
                      return pruned;
                    })()
                  : entry.mcpCredentialIdByThread;
              const { idleThreadUnloads, idleUnloadFibers } = detachIdleUnloads(
                entry,
                input.threadId,
              );
              const updatedEntry = {
                ...entry,
                attachedThreadIds,
                lastDetachedThreadId: input.threadId,
                loadedProviderThreadKeyByThread,
                linkedEnvironmentsByThread,
                mcpCredentialIdByThread,
                idleThreadUnloads,
              };
              const updated = new Map(current);
              updated.set(key, updatedEntry);
              const detachedCredential = entry.mcpCredentialIdByThread.get(input.threadId);
              // A replacement sharing the credential keeps its routes, as in releaseEntry.
              const heldElsewhere =
                detachedCredential !== undefined &&
                (isMcpCredentialReserved(input.threadId, detachedCredential) ||
                  Array.from(updated.entries()).some(
                    ([otherKey, other]) =>
                      otherKey !== key &&
                      (other.attachedThreadIds.has(input.threadId) ||
                        other.mcpCredentialIdByThread.get(input.threadId) === detachedCredential),
                  ));
              return [
                Option.some({
                  entry: updatedEntry,
                  idleUnloadFibers,
                  mcpCredentialId: heldElsewhere ? undefined : detachedCredential,
                }),
                updated,
              ] as const;
            }).pipe(Effect.tap(revokeDetached), Effect.uninterruptible);
            if (yield* leavesNewerAgent) return;
            // Keep the source attached until it confirms release. Hold the same attachment
            // lock through detach so a new load cannot be removed by the old handoff.
            const detachResult =
              handoff?.nativeThreadRef == null
                ? yield* detachAttachment
                : yield* threadAttachment.withLock(
                    threadAttachmentKey(input),
                    Effect.gen(function* () {
                      const entry = (yield* Ref.get(sessions)).get(key);
                      if (entry === undefined) return yield* detachAttachment;
                      if (
                        entry.runtime !== currentEntry?.runtime ||
                        entry.scope !== currentEntry.scope ||
                        handoff.providerSessionId !== input.providerSessionId ||
                        handoff.providerInstanceId !== entry.runtime.instanceId ||
                        handoff.appThreadId !== input.threadId
                      )
                        return yield* staleHandoff();
                      if (
                        !entry.attachedThreadIds.has(input.threadId) ||
                        !entry.supportsMultipleProviderThreads
                      )
                        return yield* detachAttachment;
                      const loadKey = entry.loadedProviderThreadKeyByThread.get(input.threadId);
                      const unloadThread = entry.exposedRuntime.unloadThread;
                      if (
                        loadKey === undefined ||
                        !isLoadKeyFor(loadKey, handoff) ||
                        unloadThread === undefined
                      )
                        return yield* staleHandoff();
                      yield* unloadThread({ providerThread: handoff, awaitClosed: true }).pipe(
                        Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                      );
                      return yield* detachAttachment;
                    }),
                  );
            if (Option.isSome(detachResult)) {
              yield* Effect.forEach(detachResult.value.idleUnloadFibers, cancelIdleFiber, {
                discard: true,
              });
            }
            // Plain detaches preserve credentials held by live shared providers across workspace handoffs.
            if (input.revokeMcpCredential === true) {
              yield* clearMcpSession(input.threadId);
            }
            if (Option.isNone(detachResult)) {
              return;
            }
            const detached = detachResult.value.entry;
            if (
              detached.attachedThreadIds.size === 0 &&
              !detached.supportsMultipleProviderThreads
            ) {
              yield* releaseEntry({
                providerSessionId: input.providerSessionId,
                onlyIfRuntime: detached.runtime,
                reason: "manual_shutdown",
                ...(input.detail === undefined ? {} : { detail: input.detail }),
                detachedThreadId: input.threadId,
              });
              return;
            }
            if (detached.supportsMultipleProviderThreads) {
              yield* unloadUnattachedProviderThreads({
                providerSessionId: input.providerSessionId,
                threadId: input.threadId,
                runtime: detached.runtime,
                unloadThread: detached.exposedRuntime.unloadThread,
                providerThreads: detachedProviderThreads.filter(
                  (providerThread) => providerThread.id !== handoff?.id,
                ),
                keepWithPendingWork: handoff !== undefined,
              });
            }
            yield* scheduleIdleRelease(input.providerSessionId);
          },
          (effect, input) =>
            effect.pipe(
              Effect.catchCause((cause): Effect.Effect<never, ProviderSessionManagerV2Error> => {
                const failure = Cause.findErrorOption(cause);
                if (Option.isSome(failure) && isWriterRetirementFailure(failure.value))
                  return Effect.fail(failure.value);
                return Effect.fail(
                  new ProviderSessionReleaseError({
                    providerSessionId: input.providerSessionId,
                    reason: "manual_shutdown",
                    // Jones: a start shows its direct cause's message, so a refusal stays readable.
                    cause: TransferPreflight.findTransferRefusal(cause) ?? cause,
                  }),
                );
              }),
            ),
        ),
        forgetLoadedProviderThread: (input) =>
          Ref.update(sessions, (current) => {
            const key = sessionKey(input.providerSessionId);
            const entry = current.get(key);
            // Only the matching load: a different key belongs to a later load of this thread.
            if (
              entry === undefined ||
              entry.loadedProviderThreadKeyByThread.get(input.threadId) !==
                providerThreadLoadKey({ ...input, runtime: entry.runtime })
            ) {
              return current;
            }
            const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
            loadedProviderThreadKeyByThread.delete(input.threadId);
            return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
          }),
        // Stored suggestions can outlive a deleted thread, so check the thread before serving one.
        subscribePromptSuggestion: (threadId) =>
          SubscriptionRef.changes(promptSuggestionStore).pipe(
            Stream.map((suggestions) => suggestions.get(threadId) ?? null),
            Stream.changes,
            Stream.mapEffect((suggestion) =>
              suggestion === null
                ? Effect.succeed(null)
                : projectionStore.getThread(threadId).pipe(
                    Effect.map((thread) => (thread.deletedAt === null ? suggestion : null)),
                    Effect.orElseSucceed(() => null),
                  ),
            ),
            Stream.changes,
          ),
      } satisfies ProviderSessionManagerV2Shape);
    }),
  );

export const layer = layerWithOptions();
