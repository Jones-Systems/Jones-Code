import {
  CommandId,
  type RunId,
  MessageId,
  NodeId,
  TurnItemId,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { RoutingLaunchSelection } from "@t3tools/contracts/jones/accountRouting";
import { DISPATCHER_SLOT_VERSION } from "@t3tools/contracts/jones/dispatcher";
import { THREAD_HISTORY_MIRROR_VERSION } from "@t3tools/contracts/jones/historyMirror";
import {
  type RemoteTaskObservation,
  REMOTE_TASK_NAMED_SETTLEMENT_VERSION,
  REMOTE_TASK_SEND_SETTLEMENT_VERSION,
} from "@t3tools/contracts/jones/remoteTaskObservation";
import { scheduledTaskOverdueMs } from "@t3tools/contracts/jones/scheduledTaskDiagnostics";
import type {
  OrchestratorMcpTaskListInput,
  OrchestratorMcpTaskListResult,
} from "@t3tools/contracts/jones/taskRoster";
import { THREAD_ATTACHMENT_FORWARDING_VERSION } from "@t3tools/contracts/jones/threadAttachmentForwarding";
import { THREAD_CONTENT_EVIDENCE_CAPABILITY } from "@t3tools/contracts/jones/threadContentEvidence";
import {
  WORKSPACE_FETCH_VERSION,
  WORKSPACE_INSPECTION_VERSION,
} from "@t3tools/contracts/jones/workspaceInspection";
import { WORKTREE_PUBLISH_VERSION } from "@t3tools/contracts/jones/worktreePublish";
import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isMovedThreadId,
  sideChatContextThreadId,
  idleCompactionOf,
  OrchestrationV2DomainEvent,
  type OrchestrationV2ForceStopThreadResult,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2TurnItem,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  liveQuestionRequestIds,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpFailure,
  type OrchestratorMcpCapabilitiesInput,
  type OrchestratorMcpModelOption,
  type OrchestratorMcpCreateThreadsInput,
  type OrchestratorMcpCreateThreadsResult,
  type OrchestratorMcpCreatedThread,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpDelegateTaskLookupInput,
  type OrchestratorMcpDelegateTaskLookupResult,
  type OrchestratorMcpDeleteScheduledTaskInput,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpDeleteScheduledTaskResult,
  type OrchestratorMcpListScheduledTasksResult,
  type OrchestratorMcpScheduledTask,
  type OrchestratorMcpScheduleTaskInput,
  type OrchestratorMcpScheduleTaskResult,
  type OrchestratorMcpTarget,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpUpdateScheduledTaskInput,
  type OrchestratorMcpListScheduledTasksInput,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadForceStopInput,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadListRow,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadItem,
  type OrchestratorMcpThreadReadPage,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendResult,
  type PeerSendReceiptResult,
  type OrchestratorMcpThreadSettleInput,
  type OrchestratorMcpThreadSettleResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  orchestratorMcpThreadMovedTo,
  orchestratorMcpThreadReadOnly,
  orchestratorMcpQueueSendNext,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type ProviderInteractionMode,
  ProviderRequestKind,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import {
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  scheduledTaskEffectiveSendMode,
  scheduledTaskThreadMode,
} from "@t3tools/contracts/scheduledTask";
import { SECRET_FILE_NOTE, SECRET_REQUEST_UNSAVED_NOTE } from "@t3tools/contracts/secretRequest";
import {
  isProviderAvailable,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValues,
} from "@t3tools/contracts/settings";
import {
  AccountRoutingControlService,
  supportedAgentRoutingFamily,
} from "../jones/accountRouting/AccountRoutingControlService.ts";
import { DispatcherSlotService } from "../jones/dispatcher/DispatcherSlotService.ts";
import * as AttachmentForwarding from "../jones/mcp/ThreadAttachmentForwarding.ts";
import { checkoutOwedListing } from "../jones/workspaceRetirement/CheckoutOwed.ts";
import { DELEGATED_LAUNCH_LOOKUP_VERSION } from "../jones/remoteDelegation/LaunchLookup.ts";
import { readTaskSendReceipt } from "../jones/remoteDelegation/SendProof.ts";
import { delegatedPeerOrigin } from "../jones/remoteDelegation/LaunchFences.ts";
import { DELEGATED_TASK_STOP_VERSION } from "../jones/remoteDelegation/StopIngress.ts";
import { owesRemoteStop } from "../jones/remoteDelegation/StopDebt.ts";
import { DELEGATED_LAUNCH_CANCELLATION_VERSION } from "../jones/remoteDelegation/LaunchCancellation.ts";
import * as ConversationPolicy from "../jones/conversationWorkspace/ConversationPolicy.ts";
import * as LinkedThreads from "../jones/linkedThreads/LinkedThreads.ts";
import { makeSideChatRenderReader } from "../jones/linkedThreads/sideChatRender.ts";
import { remoteAdmissionFeatures } from "../jones/mcp/remoteAdmissionFeatures.ts";
import * as DelegatedTaskWorkspace from "../jones/mcp/delegatedTaskWorkspace/DelegatedTaskWorkspace.ts";
import { refuseUnsolicitedSupervision } from "../jones/mcp/delegatedTaskSupervision/DelegatedTaskSupervision.ts";
import { callerKeyNamespace, callerKeyScope } from "../jones/mcp/callerKeyNamespace.ts";
import { resolveDelegateCommandId } from "../jones/mcp/delegateTaskKey.ts";
import {
  normalizeLaunchOptions,
  withBooleanOptionValues,
} from "../jones/mcp/booleanOptionValues.ts";
import {
  acceptedReplay,
  batchThreadId,
  canObserveReplay,
  recordedCreation,
  recordedDelegation,
  recordedMessage,
} from "../jones/mcp/acceptedReplay.ts";
import { readTaskNativeSession } from "../jones/taskContinuation/provenance.ts";
import { deriveLocalTaskLiveness, deriveRemoteTaskLiveness } from "../jones/taskRoster/liveness.ts";
import { readParentTaskRoster } from "../jones/taskRoster/readRoster.ts";
import * as SelfSettlementCaller from "../jones/mcp/SelfSettlementCaller.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SendIngress from "../jones/remoteDelegation/SendIngress.ts";
import { readQueuedRunHold } from "../jones/orchestration/QueuedRunHoldReport.ts";
import * as HostStartAdmissionBroker from "../jones/hostAdmission/HostStartAdmissionBroker.ts";
import { unavailable } from "./threadAccess.ts";
import { firstLineTitle } from "./firstLineTitle.ts";

import { makeDependencyStore } from "../jones/threadResultDependencies/DependencyStore.ts";
import { makeJonesTablePresence } from "../jones/persistence/JonesTablePresence.ts";
import {
  makeCancellationStore,
  type RequestCancellations,
} from "../jones/mcp/userResponseRequest/CancellationStore.ts";
import { projectThreadTimelineAttachments } from "../jones/mcp/threadTimelineAttachments.ts";
import {
  DependencyCommit,
  type OpenRequest,
} from "../jones/threadResultDependencies/DependencyCommit.ts";
import {
  canRequestResult,
  threadSendIdentity,
} from "../jones/threadResultDependencies/RemoteRequestProtocol.ts";
import {
  IncomingLinkedMessage,
  formatLinkedMessageOrigin,
} from "../jones/peerTransport/LinkedMessageOrigin.ts";
import { agentMessageBody, composeAgentMessage } from "../jones/mcp/agentMessageHeader.ts";
import {
  blockingQuestions,
  observedQuestionCount,
  observedWaitReason,
} from "../jones/remoteDelegation/BlockingQuestions.ts";
// Remote observations attribute results after the original run, unlike local restart chains.
import { latestTerminalResultRun as latestRemoteTaskResultRun } from "../jones/remoteDelegation/ChildProgress.ts";
import * as ObservationSupport from "../jones/remoteDelegation/ObservationSupport.ts";
import * as Result from "effect/Result";
import {
  prepareThreadContentEvidence,
  admitThreadEvidencePage,
} from "../jones/mcp/threadContentEvidence.ts";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import {
  getProviderOptionCurrentValue,
  modelSelectionsEqual,
  selectableProviderOptionChoices,
  serviceTierSpeed,
} from "@t3tools/shared/model";
import { foldSearchText } from "@t3tools/shared/path";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/jones/threadAttention";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  withAccountLaunchBinding,
  type AutoLaunchWorkspace,
} from "../jones/accountRouting/accountBinding.ts";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { replaceHiddenModel } from "@t3tools/shared/listedModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveModelFavoriteSlug } from "@t3tools/shared/serverSettings";
import { bareThreadLinkHref, formatThreadLink } from "@t3tools/shared/threadLinks";
import { threadPullRequestUpdatedAtMs } from "@t3tools/shared/threadPullRequests";
import { fileChangeOperation } from "@t3tools/shared/toolActivity";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import type {
  ActiveThreadListEntry,
  ProjectionRecordField,
  ProjectionRecordFilter,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  isQuietFollowup,
  parentJoinedFollowup,
  runOutcome,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { placeholderThreadTitle } from "../orchestration-v2/placeholderThreadTitle.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { pendingGuardHolds } from "../jones/destructiveGuardHold/threadState.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  callerThread,
  clientModeCeiling,
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
  threadLinkFor,
} from "./McpInvocationContext.ts";
import * as ToolFailures from "./ToolFailures.ts";
import * as SpawnGroup from "./spawnGroup.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as HistoryReads from "../diagnostics/HistoryReads.ts";
import {
  interactionModeRank,
  agentModePickProblem,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
  taskPrompt,
  withoutAgentModePicks,
} from "./delegatedTaskModes.ts";
import {
  checkAutoAccountRuntimeCeiling,
  existingAccountRoutingWorkspaceRequired,
  launchRoutingIntent,
  familyOnlyDelegation,
  localAccountRoutingRequired,
  makeMcpAutoAccountSelector,
  type CapabilitiesResult,
  type DelegateTaskInput,
} from "../jones/mcp/accountRouting.ts";
import {
  assertSendableThread,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  assertTargetWithinLimits,
  isLiveCallerShell,
  launchCommandId,
  readableDelegatedTaskId,
  targetRequired,
  threadNotFound,
  validateThreadWaitTimeoutMs,
} from "./threadAccess.ts";
import { WITHHELD, withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import { requireGateScriptAllowed } from "../jones/scheduledTasks/gateScript.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { openQuestionsText } from "../peer/remoteQuestion.ts";

const DEFAULT_SECRET_REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_SECRET_REQUEST_TIMEOUT_MS = 60 * 60 * 1_000;
const isTaskWakeDomainEvent = Schema.is(OrchestrationV2DomainEvent);
const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "run.created" },
  { thread: "child", eventType: "thread.metadata-updated" },
  { thread: "child", eventType: "thread.settled" },
  { thread: "child", eventType: "thread.archived" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;
const SECRET_REQUEST_POLL_INTERVAL_MS = 500;
const SECRET_REQUEST_STEER_DELIVERY_WAIT_MS = 500;
const MAX_LISTED_TASKS = 10;
const DEFAULT_THREAD_LIST_LIMIT = 10;
const THREAD_LIST_ROSTER_LIMIT = 20;
const DEFAULT_THREAD_READ_LIMIT = 10;
const DEFAULT_THREAD_RUN_LIMIT = 1;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 500;
const THREAD_READ_TRUNCATED_NOTE =
  "Some items are cut off (`textTruncated`). For the rest, raise `maxCharsPerItem`, or read again with that `itemId` and `textOffset=nextTextOffset`.";
const THREAD_PULL_REQUEST_PREVIEW_LIMIT = 5;
// Claude Code saves MCP results over ~25k tokens to a file instead of showing them. Bytes, not
// chars: CJK text runs near one token per char, which a char budget lets through at 30k tokens.
const THREAD_RESULT_MAX_BYTES = 30_000;
// Leave room for the item's text and evidence even when the page budget reaches its floor.
const THREAD_READ_ITEM_ATTACHMENT_MAX_BYTES = THREAD_RESULT_MAX_BYTES / 4;

function promptTitle(prompt: string): string {
  return graphemePrefix(firstLineTitle(prompt) ?? "", 80);
}

interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

export interface OrchestratorMcpServiceShape {
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<CapabilitiesResult, OrchestratorMcpFailure>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: DelegateTaskInput,
    beforeWrite?: Effect.Effect<void, OrchestratorMcpFailure>,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly lookupDelegatedTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskLookupInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskLookupResult, OrchestratorMcpFailure>;
  readonly taskStatus: (
    scope: McpInvocationScope,
    taskId: NodeId,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly listTasks: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpTaskListInput,
  ) => Effect.Effect<OrchestratorMcpTaskListResult, OrchestratorMcpFailure>;
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  readonly createThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpCreateThreadsInput,
  ) => Effect.Effect<OrchestratorMcpCreateThreadsResult, OrchestratorMcpFailure>;
  readonly scheduleTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpScheduleTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly listScheduledTasks: (
    scope: McpInvocationScope,
    input: OrchestratorMcpListScheduledTasksInput,
  ) => Effect.Effect<OrchestratorMcpListScheduledTasksResult, OrchestratorMcpFailure>;
  readonly updateScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpUpdateScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly deleteScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDeleteScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpDeleteScheduledTaskResult, OrchestratorMcpFailure>;
  /** Only status reaches the agent, never this value. */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadPage, OrchestratorMcpFailure>;
  readonly settleThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSettleInput,
  ) => Effect.Effect<OrchestratorMcpThreadSettleResult, OrchestratorMcpFailure>;
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: SendIngress.SendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly lookupSendReceipt: (
    scope: McpInvocationScope,
    input: SendIngress.ReceiptLookupInput,
  ) => Effect.Effect<PeerSendReceiptResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
  readonly forceStopThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadForceStopInput,
  ) => Effect.Effect<OrchestrationV2ForceStopThreadResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("t3/mcp/OrchestratorMcpService") {}

export const isThreadManagementError = Schema.is(ThreadManagementService.ThreadManagementError);

function failure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

export function threadManagementFailure(error: unknown): OrchestratorMcpFailure {
  if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return failure("thread_not_found", error.message);
    case "ThreadManagementRunNotFoundError":
      return failure("run_not_found", error.message);
    case "ThreadManagementThreadArchivedError":
    case "ThreadManagementWorktreeRestoreError":
      return failure("thread_not_sendable", error.message);
    case "ThreadManagementNoSteerableRunError":
      return failure(
        "thread_not_sendable",
        `${error.message} Send with mode: "auto" or "queue" to start a new turn there.`,
      );
    case "ThreadManagementRunOutputRejectedError":
      return failure("invalid_request", error.message);
    case "ThreadManagementThreadNotInterruptibleError":
      return failure("thread_not_interruptible", error.message);
    case "ThreadManagementProjectionLoadError":
      return ToolFailures.orchestrationFailure(
        error.afterDispatch ? "post_dispatch" : "target",
        error.message,
      );
    case "ThreadManagementDurableRunProjectionError":
      return ToolFailures.orchestrationFailure("post_dispatch", error.message);
    case "ThreadManagementProjectThreadsListError":
      return failure("orchestration_error", error.message);
    case "ThreadManagementProviderInstanceDisabledError":
      return failure("invalid_request", error.message);
  }
}

const threadRecordFailure =
  (stage: "caller" | "target" | "timeline" | "messages" | "acknowledge") => (error: unknown) =>
    ToolFailures.atStage(threadManagementFailure(error), stage);

// Without a reason, a Stop reads as the user's (see RUN_STOPPED_BY_USER_REASON).
function agentStopReason(reason: string | undefined): string {
  return reason === undefined ? "Stopped by an agent" : `Stopped by an agent: ${reason}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scheduledTaskSummary(
  task: ScheduledTask,
  mayRun: boolean,
  nowMs: number,
): OrchestratorMcpScheduledTask {
  const overdueMs = scheduledTaskOverdueMs(task, nowMs);
  return {
    scheduledTaskId: task.id,
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    projectId: task.projectId,
    boundThreadId: task.threadId,
    freshSession: scheduledTaskThreadMode(task) === "fresh_session",
    threadMode: scheduledTaskThreadMode(task),
    modelSelection: task.modelSelection,
    // A fresh-session or new-thread task always queues; the stored mode returns with `continue`.
    sendMode: scheduledTaskEffectiveSendMode(task),
    schedule: task.schedule,
    nextRunAt: task.nextRunAt,
    lastRunStatus:
      task.lastRunStatus === "succeeded" && (task.lastRunQueued || task.lastRunInProgress)
        ? "running"
        : task.lastRunStatus,
    ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
    lastRunAt: task.lastRunAt,
    lastRunError: task.lastRunError,
    runCount: task.runCount,
    ...(task.gateScript === undefined ? {} : { gateScript: task.gateScript }),
    ...(overdueMs === undefined ? {} : { overdueMs }),
    ...(task.webhook?.url == null || !mayRun || task.blockedByPolicy !== undefined
      ? {}
      : { webhookUrl: task.webhook.url }),
    ...(task.webhook === undefined
      ? {}
      : { webhookSignature: task.webhook.hasSecret ? "set" : "none" }),
    ...(task.blockedByPolicy === undefined ? {} : { blockedByPolicy: task.blockedByPolicy }),
  };
}

/**
 * Large catalogs (OpenCode, Cursor, Pi) can list hundreds of models, so agents
 * get a short list by default and search for the rest. These providers have
 * small official catalogs, so all their current models are listed.
 */
const FULL_CATALOG_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent", "muse"]);
const LISTED_MODEL_LIMIT = 8;

type ModelPreferences =
  | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
  | undefined;

/** The models the user has not hidden, in their chosen order. */
function visibleModels(provider: ServerProvider, preferences: ModelPreferences) {
  const order = preferences?.modelOrder ?? [];
  const rank = new Map(order.map((slug, index) => [slug, index]));
  const rankOf = (model: ServerProviderModel) => rank.get(model.slug) ?? order.length;
  return provider.models
    .filter((model) => model.isCustom || !preferences?.hiddenModels?.includes(model.slug))
    .toSorted((a, b) => rankOf(a) - rankOf(b));
}

function providerSearchTextAndWords(
  provider: Pick<ServerProvider, "instanceId" | "driver" | "displayName">,
) {
  const providerText = foldSearchText(
    `${provider.instanceId} ${provider.driver} ${provider.displayName ?? ""}`,
  );
  // Whole ids like "codex-work" and their parts both name the provider.
  const providerWords = new Set(
    [...providerText.split(/\s+/), ...providerText.split(/[^\p{L}\p{N}\p{M}]+/u)].filter(Boolean),
  );
  return { providerText, providerWords };
}

/**
 * Lists visible models, keeping pinned models and limiting large catalogs by default.
 * Whole provider words select the provider; partial words filter models when any match.
 */
function listCapabilityModels(input: {
  readonly provider: ServerProvider;
  readonly preferences: ModelPreferences;
  readonly isPinned: (model: ServerProviderModel) => boolean;
  readonly searchTerms: ReadonlyArray<string>;
}) {
  const visible = visibleModels(input.provider, input.preferences);
  const { providerText, providerWords } = providerSearchTextAndWords(input.provider);
  const modelText = (model: ServerProviderModel) =>
    foldSearchText(`${model.slug} ${model.name} ${model.subProvider ?? ""}`);
  // Part of a provider word ("agent" in "claudeAgent") names the provider unless a model matches it.
  const modelTerms = input.searchTerms.filter(
    (term) =>
      !providerWords.has(term) &&
      (!providerText.includes(term) || visible.some((model) => modelText(model).includes(term))),
  );
  if (modelTerms.length > 0) {
    const matches = visible.filter((model) => {
      const text = modelText(model);
      return modelTerms.every((term) => text.includes(term));
    });
    const listed = matches.slice(0, LISTED_MODEL_LIMIT);
    return { listed, omitted: matches.length - listed.length };
  }
  const current = visible.filter((model) => !model.isLegacy);
  const shown = new Set(
    FULL_CATALOG_DRIVERS.has(input.provider.driver)
      ? current
      : current.slice(0, LISTED_MODEL_LIMIT),
  );
  const listed = visible.filter((model) => input.isPinned(model) || shown.has(model));
  return { listed, omitted: visible.length - listed.length };
}

/** Names advertised slugs to retry with: same last `/` segment first, else a short list. */
function advertisedModelsHint(models: ReadonlyArray<ServerProviderModel>, requested: string) {
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return `Did you mean ${close
      .slice(0, LISTED_MODEL_LIMIT)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const listed = models
    .toSorted((a, b) => Number(a.isLegacy ?? false) - Number(b.isLegacy ?? false))
    .slice(0, LISTED_MODEL_LIMIT);
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
}

const STANDARD_SERVICE_TIER = { id: "serviceTier", value: "default" } as const;

function defaultsToFastTier(descriptor: ProviderOptionDescriptor): boolean {
  if (descriptor.id !== STANDARD_SERVICE_TIER.id || descriptor.type !== "select") return false;
  const current = getProviderOptionCurrentValue(descriptor);
  return (
    serviceTierSpeed(descriptor.options.find(({ id }) => id === current)) !== null &&
    descriptor.options.some(({ id }) => id === STANDARD_SERVICE_TIER.value)
  );
}

/** The CLI and outside apps act for the user directly, so the user's configured tier applies there. */
export const isAgentCaller = (scope: McpInvocationScope) =>
  scope.thread !== undefined || scope.client?.linked === true;

/** The id this catalog lists for a tier. Codex takes `fast` and `priority` for the same one. */
function listedServiceTier(
  descriptor: ProviderOptionDescriptor | undefined,
  tier: ProviderOptionSelection["value"] | undefined,
): string | undefined {
  if (descriptor?.id !== STANDARD_SERVICE_TIER.id || descriptor.type !== "select") return undefined;
  const listed =
    descriptor.options.find(({ id }) => id === tier) ??
    (tier === "fast" || tier === "priority"
      ? descriptor.options.find((choice) => serviceTierSpeed(choice) === "fast")
      : undefined);
  return listed?.id;
}

/** Fast was a `fastMode` toggle before Codex listed service tiers; older saved selections still hold it. */
function withLegacyFastMode(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (
    !options?.some(({ id, value }) => id === "fastMode" && value === true) ||
    options.some(({ id }) => id === STANDARD_SERVICE_TIER.id)
  )
    return options;
  const fast = listedServiceTier(
    descriptors?.find(({ id }) => id === STANDARD_SERVICE_TIER.id),
    "fast",
  );
  return fast === undefined
    ? options
    : options.map((option) =>
        option.id === "fastMode" ? { id: STANDARD_SERVICE_TIER.id, value: fast } : option,
      );
}

/**
 * Codex fills an unset tier from the user's `config.toml`, so delegated work that nobody asked to
 * run Fast must name Standard. Slower configured tiers, such as Flex, still apply.
 */
function withoutUnrequestedFastTier(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options?.some(({ id }) => id === STANDARD_SERVICE_TIER.id)) return options;
  return descriptors?.some(defaultsToFastTier)
    ? [...(options ?? []), STANDARD_SERVICE_TIER]
    : options;
}

/** Option ids and allowed values are all a delegating agent needs; labels are UI copy. */
function capabilityModelOption(
  descriptor: ProviderOptionDescriptor,
  serviceTier: ProviderOptionSelection["value"] | undefined,
): OrchestratorMcpModelOption {
  const defaultValue =
    listedServiceTier(descriptor, serviceTier) ?? getProviderOptionCurrentValue(descriptor);
  return {
    id: descriptor.id,
    values:
      descriptor.type === "boolean"
        ? [false, true]
        : selectableProviderOptionChoices(descriptor).map((choice) => choice.id),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
  };
}

const ACP_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");

const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/** Antigravity 1.3 IDs append the thinking level (`gemini-3.8-flash-high`); the agent still accepts them. */
function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || advertisedModel(provider, model)) return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    );
  if (thinking?.type === "select" && thinking.options.some((choice) => choice.id === value)) {
    return { model: family, thinking: { id: thinking.id, value } };
  }
}

/** A folder's own provider config can add models that only its workspace snapshot lists. */
export const withWorkspaceModels = (
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
): ReadonlyArray<ServerProvider> =>
  cwd === undefined
    ? providers
    : providers.map((provider) => {
        const models = provider.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === cwd,
        )?.models;
        return models === undefined ? provider : { ...provider, models };
      });

/** The selection for work an agent starts on a model it named or took from the project's default. */
export function agentStartedSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
): ModelSelection {
  const provider = withWorkspaceModels(providers, cwd).find(
    ({ instanceId }) => instanceId === selection.instanceId,
  );
  const descriptors =
    provider && advertisedModel(provider, selection.model)?.capabilities?.optionDescriptors;
  const options = withoutUnrequestedFastTier(
    withLegacyFastMode(selection.options, descriptors),
    descriptors,
  );
  return options === undefined ? selection : { ...selection, options };
}

const withV = (version: string) => (version.startsWith("v") ? version : `v${version}`);

/**
 * On the generic ACP driver an unlisted model can belong to the catalog another picked option
 * switches to (an agent's provider choice). Returns the listed model whose descriptors offer that
 * switch; the ACP session checks the model against the catalog the agent advertises after applying
 * it. Other drivers hand an unknown slug straight to their CLI, so they keep the up-front refusal.
 */
export const modelCatalogSwitchedByOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
) => {
  if (
    provider.driver !== ACP_DRIVER_KIND ||
    options === undefined ||
    advertisedModel(provider, model) !== undefined
  ) {
    return undefined;
  }
  return provider.models.find((candidate) =>
    options.some((selection) => {
      const descriptor = candidate.capabilities?.optionDescriptors?.find(
        (entry) => entry.id === selection.id,
      );
      return (
        descriptor?.type === "select" &&
        descriptor.role === undefined &&
        descriptor.currentValue !== selection.value &&
        descriptor.options.some((choice) => choice.id === selection.value)
      );
    }),
  );
};

/** A provider that lists no models accepts any slug. */
export const requireAdvertisedModel = (provider: ServerProvider, model: string) => {
  if (provider.models.length === 0 || advertisedModel(provider, model) !== undefined) {
    return Effect.void;
  }
  const updateRequired = provider.updateRequiredModels?.find(
    (candidate) => candidate.slug === model,
  );
  const detectedVersion = provider.installedVersion ?? provider.version;
  return Effect.fail(
    failure(
      "model_unavailable",
      updateRequired === undefined
        ? `Model ${model} is not advertised by provider ${provider.instanceId}. ${advertisedModelsHint(provider.models, model)}`
        : `Model ${model} needs provider ${provider.instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${detectedVersion === null ? "an unknown version" : withV(detectedVersion)}. Ask the user to update it or point the provider's binary path at a newer install.`,
    ),
  );
};

function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

/** Older persisted selections or providers without descriptors can still hold options a model does not declare. */
function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

const selectsModel = (selection: ModelSelection, provider: ServerProvider, model: string) =>
  selection.instanceId === provider.instanceId &&
  (advertisedModel(provider, selection.model)?.slug ?? selection.model) ===
    (advertisedModel(provider, model)?.slug ?? model);

/**
 * The options the user saved with their default or fallback model, when an agent starts work on that
 * model. An agent's own mode is left out: a saved one must not widen what that work may do.
 */
export function savedModelOptions(
  settings: Pick<ServerSettingsValues, "defaultModelSelection" | "fallbackModelSelection">,
  provider: ServerProvider,
  model: string,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const saved = [settings.defaultModelSelection, settings.fallbackModelSelection].find(
    (selection) => selection !== null && selectsModel(selection, provider, model),
  );
  const descriptors = advertisedModel(provider, model)?.capabilities?.optionDescriptors;
  return withoutAgentModePicks(
    knownOptions(
      withLegacyFastMode(normalizeLaunchOptions(descriptors, saved?.options), descriptors),
      descriptors,
    ),
    descriptors ?? [],
  );
}

/** Skip checks without descriptors; reject duplicate IDs because consumers disagree on precedence. */
function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = selectableProviderOptionChoices(descriptor)
        .map((choice) => choice.id)
        .join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

/** Validate and normalize requested options against the model's advertised option descriptors. */
export const validateModelOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptorModel: ServerProviderModel | undefined = advertisedModel(provider, model),
): Effect.Effect<ReadonlyArray<ProviderOptionSelection> | undefined, OrchestratorMcpFailure> => {
  const descriptors = descriptorModel?.capabilities?.optionDescriptors;
  const normalized = normalizeLaunchOptions(descriptors, options);
  if (normalized === undefined) return Effect.undefined;
  const invalid = invalidOptionSelections(normalized, descriptors);
  return invalid.length > 0
    ? Effect.fail(
        failure(
          "invalid_request",
          `Model ${model} on provider ${provider.instanceId} rejected options: ${invalid.join(" ")}`,
        ),
      )
    : Effect.succeed(normalized);
};

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  switch (run === undefined ? undefined : runOutcome(run)) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "running":
    case undefined:
      return "running";
  }
}

function workingTaskStatus(runStatus: OrchestrationV2Run["status"]) {
  return runStatus === "queued" || runStatus === "starting" ? runStatus : "running";
}

export function delegatedTaskRun(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = childProjection.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun !== undefined) return taskRun;
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

function delegatedTaskWork(
  child: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "messages" | "contextTransfers" | "subagents" | "providerThreads"
  >,
  task: OrchestrationV2Subagent,
  limitedRunIds: ReadonlySet<RunId>,
) {
  const childRun = delegatedTaskRun(child, task);
  const progress = delegatedTaskProgress(child, {
    unsettled: task.result === null && task.cancelledRunId === undefined,
    limitedRunIds,
  });
  const followupRuns =
    childRun?.delegatedTaskId === task.id ? delegatedTaskRuns(child, task.id) : undefined;
  const taskResultRun =
    followupRuns === undefined
      ? progress.resultRun
      : delegatedTaskResultRun(
          followupRuns,
          task.cancelledRunId === undefined ? child.messages : [],
          limitedRunIds,
        );
  return { childRun, progress, followupRuns, taskResultRun };
}

/** A peer's follow-up wakes the parent only once the parent or the user wrote into its runs. */
function followupWakesParent(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  task: OrchestrationV2Subagent,
): boolean {
  const runIds = new Set(delegatedTaskRuns(child, task.id).map((run) => run.id));
  return parentJoinedFollowup(
    child.messages.filter((message) => message.runId !== null && runIds.has(message.runId)),
    task.threadId,
  );
}

export function hasPendingChildRuns(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  limitedRunIds: ReadonlySet<RunId> = new Set(),
): boolean {
  return childProjection.runs.some(
    (run) =>
      !ThreadManagementService.isTerminalRunStatus(run.status) &&
      !(run.status === "queued" && (run.queueHeld === true || limitedRunIds.has(run.id))) &&
      (delegatedRun === undefined || run.ordinal > delegatedRun.ordinal),
  );
}

function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function endsTaskWait(result: OrchestratorMcpDelegateTaskResult): boolean {
  return (
    result.waitReason !== undefined ||
    result.hasPendingQuestion ||
    result.pendingApproval !== null ||
    isTerminalTaskStatus(result.status)
  );
}

const isApprovalRequestKind = Schema.is(ProviderRequestKind);

function pendingTaskApproval(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
  taskId: NodeId,
  originalRun: OrchestrationV2Run | undefined,
) {
  const taskRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          !ThreadManagementService.isTerminalRunStatus(run.status) &&
          (run.delegatedTaskId === taskId ||
            // Legacy tasks own only their original run, not later turns in the child thread.
            (run.delegatedTaskId === undefined && run.id === originalRun?.id)),
      )
      .map((run) => run.id),
  );
  let approval: OrchestratorMcpDelegateTaskResult["pendingApproval"] = null;
  let oldestCreatedAt = Infinity;
  for (const request of child.runtimeRequests) {
    if (
      request.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      !isApprovalRequestKind(request.kind)
    ) {
      continue;
    }
    const runId = child.nodes.find((node) => node.id === request.nodeId)?.runId;
    if (runId === undefined || runId === null || !taskRunIds.has(runId)) continue;
    const createdAt = DateTime.toEpochMillis(request.createdAt);
    if (createdAt < oldestCreatedAt) {
      oldestCreatedAt = createdAt;
      approval = { requestId: request.id, kind: request.kind, runId };
    }
  }
  return approval;
}

/** Every task `directAppOwnedChildTasks` can return, so callers load only those. */
function directChildTaskIds(
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<NodeId> {
  const ids = new Set<NodeId>();
  if (target.thread.forkedFrom?.type === "node") ids.add(target.thread.forkedFrom.nodeId);
  for (const run of target.runs) {
    if (returnedRunIds.has(run.id) && run.delegatedTaskId !== undefined) {
      ids.add(run.delegatedTaskId);
    }
  }
  return [...ids];
}

function directAppOwnedChildTasks(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<OrchestrationV2Subagent> {
  const original = parent.subagents.find(
    (task) =>
      task.origin === "app_owned" &&
      task.threadId === parent.thread.id &&
      task.id ===
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined) &&
      task.childThreadId === target.thread.id,
  );
  const taskIds = new Set(
    target.runs
      .filter((run) => returnedRunIds.has(run.id))
      .map((run) => run.delegatedTaskId ?? original?.id),
  );
  return parent.subagents.filter(
    (task) =>
      taskIds.has(task.id) &&
      task.origin === "app_owned" &&
      task.childThreadId === target.thread.id,
  );
}

// The child's transfers include the results it sent, so the parent's transfers are never read.
function taskResultTransfer(
  parentThreadId: ThreadId,
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
) {
  const originalRun = delegatedTaskRun(child, task);
  const resultRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          run.delegatedTaskId === task.id ||
          (originalRun?.delegatedTaskId === undefined && run.delegatedTaskId === undefined),
      )
      .map((run) => run.id),
  );
  if (originalRun !== undefined) resultRunIds.add(originalRun.id);
  return child.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parentThreadId &&
      ((transfer.sourcePoint.runId !== undefined && resultRunIds.has(transfer.sourcePoint.runId)) ||
        (transfer.sourcePoint.runId === undefined && originalRun?.delegatedTaskId === undefined)),
  );
}

function pageIncludesTerminalTaskResult(input: {
  readonly items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
  readonly run: OrchestrationV2Run;
  readonly target: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "turnItems" | "providerTurns"
  >;
}): boolean {
  const result = subagentResultForRun(input.target, input.run);
  if (result.messageId === null && result.turnItemId === null) return false;

  const onPage = (matches: (item: OrchestratorMcpThreadTimelineItem) => boolean) =>
    input.items.some(
      (item) =>
        item.sourceThreadId === input.target.thread.id &&
        matches(item) &&
        item.text !== null &&
        !item.textTruncated,
    );
  // The result ends with the stop reason, so the page shows it only when it has both.
  const notice = subagentStopNotice(input.target, input.run);
  return (
    onPage(
      (item) =>
        (result.turnItemId !== null && item.itemId === result.turnItemId) ||
        (result.messageId !== null &&
          item.type === "assistant_message" &&
          item.messageId === result.messageId),
    ) &&
    (notice === undefined || onPage((item) => item.itemId === notice.id))
  );
}

function latestTerminalResultRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  awaitingContinuationRun: OrchestrationV2Run | undefined,
): OrchestrationV2Run | undefined {
  const monitorRunIds = new Set(
    projection.messages
      .filter((message) => message.notification?.source.kind === "monitor")
      .map((message) => message.runId),
  );
  // A restart-cut run, and each cut run before it in the chain, has no outcome while a
  // continuation is pending, live, or ran to a result.
  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const supersededRunIds = new Set<RunId>();
  const supersede = (runId: RunId | undefined) => {
    let id = runId;
    while (id !== undefined && !supersededRunIds.has(id)) {
      supersededRunIds.add(id);
      id = runsById.get(id)?.restartContinuationOfRunId;
    }
  };
  supersede(awaitingContinuationRun?.id);
  for (const run of projection.runs) {
    if (
      !ThreadManagementService.isTerminalRunStatus(run.status) ||
      (run.status !== "rolled_back" && run.startedAt !== null)
    )
      supersede(run.restartContinuationOfRunId);
  }
  return projection.runs
    .filter(
      (run) =>
        ThreadManagementService.isTerminalRunStatus(run.status) &&
        !monitorRunIds.has(run.id) &&
        !supersededRunIds.has(run.id) &&
        run.status !== "rolled_back" &&
        (run.id === delegatedRun?.id || run.startedAt !== null),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || runRanAfter(run, latest) ? run : latest),
      undefined,
    );
}

function canExposeTaskRunResult(run: OrchestrationV2Run | undefined): run is OrchestrationV2Run {
  return (
    run !== undefined && run.status !== "rolled_back" && isTerminalTaskStatus(taskStatusForRun(run))
  );
}

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

export function stableCommandId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
  readonly index?: number;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.operation),
      stablePart(input.requestKey),
      ...(input.index === undefined ? [] : [String(input.index)]),
    ].join(":"),
  );
}

function stableThreadId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): ThreadId {
  return ThreadId.make(
    [
      "thread",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.requestNamespace),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function threadTitle(input: {
  readonly parentTitle: string;
  readonly prompt: string | undefined;
  readonly title: string | undefined;
  readonly index: number;
}): string {
  const detail = firstLineTitle(input.title) ?? firstLineTitle(input.prompt);
  if (!detail) return placeholderThreadTitle(input.parentTitle, input.index);
  return detail.length <= 80 ? detail : `${graphemePrefix(detail, 77)}...`;
}

function threadSettlement(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): Pick<OrchestratorMcpThreadListItem, "settled" | "settledAt"> {
  const settled = thread.settledOverride === "settled";
  return {
    settled,
    settledAt: settled && thread.settledAt !== null ? DateTime.formatIso(thread.settledAt) : null,
  };
}

function threadSnooze(
  thread: Parameters<typeof isSnoozed>[0],
  nowMs: number,
): Pick<OrchestratorMcpThreadListItem, "snoozed" | "snoozedUntil"> {
  const snoozed = isSnoozed(thread, nowMs);
  return {
    snoozed,
    snoozedUntil:
      snoozed && thread.snoozedUntil != null ? DateTime.formatIso(thread.snoozedUntil) : null,
  };
}

// Providers report whole shell commands here; uncut, one row can outgrow THREAD_RESULT_MAX_BYTES.
function backgroundTaskDescription(description: string): string {
  if (description.length <= DEFAULT_THREAD_ITEM_MAX_CHARS) return description;
  return `${graphemePrefix(description, DEFAULT_THREAD_ITEM_MAX_CHARS - 3).trimEnd()}...`;
}

/**
 * Jones exposes the shell's declared task fields, including parent and provider links,
 * to authorized roster readers. Other provider metadata stays internal.
 * An absent roster is unknown, so
 * its fields stay absent; a capped list roster still reports the full roster's hold.
 */
function threadBackgroundWork(
  thread: Pick<OrchestrationV2ThreadShell, "blockedOnThreadWait" | "pendingBackgroundTasks">,
  limit?: number,
): Pick<
  OrchestratorMcpThreadListItem,
  | "blockedOnThreadWait"
  | "pendingBackgroundTasks"
  | "backgroundHoldsCompletion"
  | "pendingBackgroundTasksTruncated"
> {
  const blockedOnThreadWait = thread.blockedOnThreadWait === true;
  const tasks = thread.pendingBackgroundTasks;
  if (tasks === undefined) return { blockedOnThreadWait };
  const pendingBackgroundTasks = limit === undefined ? tasks : tasks.slice(0, limit);
  return {
    blockedOnThreadWait,
    pendingBackgroundTasks: pendingBackgroundTasks.map((task) => ({
      taskId: task.taskId,
      ...(task.runId === undefined ? {} : { runId: task.runId }),
      kind: task.kind,
      ...(task.description === undefined
        ? {}
        : { description: backgroundTaskDescription(task.description) }),
      ...(task.command === undefined ? {} : { command: task.command }),
      ...(task.itemId === undefined ? {} : { itemId: task.itemId }),
      ...(task.sourceThreadId === undefined ? {} : { sourceThreadId: task.sourceThreadId }),
      ...(task.parentTaskId === undefined ? {} : { parentTaskId: task.parentTaskId }),
      ...(task.nativeItemId === undefined ? {} : { nativeItemId: task.nativeItemId }),
      ...(task.kind === "subagent" && task.providerInstanceId !== undefined
        ? { providerInstanceId: task.providerInstanceId }
        : {}),
      ...(task.awaited === undefined ? {} : { awaited: task.awaited }),
      ...(task.needsUserAction === undefined ? {} : { needsUserAction: task.needsUserAction }),
      ...(task.kind === "subagent" && task.childThreadId !== undefined
        ? { childThreadId: task.childThreadId }
        : {}),
    })),
    backgroundHoldsCompletion: backgroundWorkHoldsCompletion(tasks),
    pendingBackgroundTasksTruncated: pendingBackgroundTasks.length < tasks.length,
  };
}

function threadPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  includeLinks = true,
): Pick<
  OrchestratorMcpThreadListItem,
  "pullRequests" | "pullRequestCount" | "openPullRequestCount"
> {
  const visible = visibleThreadPullRequests(links ?? []);
  if (!includeLinks) return { pullRequestCount: visible.length };
  const open = visible.filter(
    (link) => link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed",
  );
  return {
    pullRequests: open
      .toSorted(
        (left, right) =>
          Number(right.watch !== undefined) - Number(left.watch !== undefined) ||
          threadPullRequestUpdatedAtMs(right) - threadPullRequestUpdatedAtMs(left),
      )
      .slice(0, THREAD_PULL_REQUEST_PREVIEW_LIMIT)
      .map((link) => ({
        host: normalizeThreadPullRequestKey(link).host,
        repository: link.repository,
        number: link.number,
        url: link.url,
        source: link.source,
        state: link.snapshot?.state ?? null,
        watching: link.watch !== undefined,
        watchStartedAt: link.watch?.startedAt ?? null,
      })),
    pullRequestCount: visible.length,
    openPullRequestCount: open.length,
  };
}

// Awaited background work keeps a thread live after its turn ends, as auto-settle and the sidebar treat it.
function threadStatus(
  activeStatus: OrchestratorMcpThreadListItem["status"] | null | undefined,
  settledStatus: OrchestratorMcpThreadListItem["status"],
  pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"],
) {
  if (activeStatus != null) return activeStatus;
  if (settledStatus === "failed") return settledStatus;
  return backgroundWorkHoldsCompletion(pendingBackgroundTasks ?? []) ? "waiting" : settledStatus;
}

const LIVE_LISTED_THREAD_STATUSES: ReadonlySet<OrchestratorMcpThreadListItem["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

function listedThreadStatus(shell: OrchestrationV2ThreadShell) {
  return threadStatus(shell.activityRunStatus, shell.status, shell.pendingBackgroundTasks);
}

function listItemFromShell(
  scope: McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
): OrchestratorMcpThreadListItem {
  return {
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    link: bareThreadLinkHref(
      { environmentId: scope.environmentId, threadId: shell.id },
      scope.client?.hostedAppUrl,
    ),
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    status: listedThreadStatus(shell),
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    threadMessagesBlocked: shell.threadMessagesBlocked ?? false,
    linkedPullRequest: shell.linkedPullRequest ?? null,
    ...threadPullRequests(shell.pullRequests),
    ...threadSettlement(shell),
    ...threadSnooze(shell, nowMs),
    pinned: shell.pinnedAt != null,
    ...(scope.threadGroups === true && shell.group ? { group: shell.group } : {}),
    ...threadBackgroundWork(shell, THREAD_LIST_ROSTER_LIMIT),
    waitingForInput: shell.pendingRuntimeRequest !== null,
    // Jones: lets external cleanup protect a checkout an answer, watch or pin still needs.
    ...checkoutOwedListing(shell),
    parentThreadId: shell.lineage.parentThreadId,
    relationshipToParent: shell.lineage.relationshipToParent,
    ...orchestratorMcpThreadReadOnly(shell),
    ...orchestratorMcpThreadMovedTo(shell),
    ...(shell.delegatedFrom == null ? {} : { delegatedFrom: shell.delegatedFrom }),
    ...(shell.archivedAt == null ? {} : { archivedAt: DateTime.formatIso(shell.archivedAt) }),
    itemCount: shell.visibleItemCount,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };
}

const withoutUnset = <T extends object>(fields: T) =>
  Object.fromEntries(
    Object.entries(fields).filter(
      ([, value]) => Boolean(value) && !(Array.isArray(value) && value.length === 0),
    ),
  ) as Partial<T>;

/**
 * A listed thread for the caller. Only a thread's agent gets the short row: the CLI and linked
 * environments can run an older version, whose schema needs every field.
 */
export function threadListRowFor(
  scope: Pick<McpInvocationScope, "thread">,
  listedProjectId: ProjectId | null,
  item: OrchestratorMcpThreadListRow,
): OrchestratorMcpThreadListRow {
  if (scope.thread === undefined) return item;
  const {
    projectId,
    latestRunId: _latestRunId,
    interactionMode,
    linkedPullRequest,
    pullRequests,
    pullRequestCount,
    openPullRequestCount,
    settled: _settled,
    snoozed: _snoozed,
    pinned,
    blockedOnThreadWait,
    pendingBackgroundTasks,
    waitingForInput,
    parentThreadId,
    relationshipToParent,
    ...row
  } = item;
  return {
    ...row,
    ...(projectId === listedProjectId ? {} : { projectId }),
    ...(interactionMode === "default" ? {} : { interactionMode }),
    ...withoutUnset({
      linkedPullRequest,
      pullRequests,
      pullRequestCount,
      openPullRequestCount,
      pinned,
      blockedOnThreadWait,
      pendingBackgroundTasks,
      waitingForInput,
      parentThreadId,
      relationshipToParent,
    }),
  };
}

function agentReadItem(
  threadId: ThreadId,
  {
    visibility,
    sourceThreadId,
    messageId,
    createdBy,
    creationSource,
    status,
    title,
    text,
    textTruncated,
    ...item
  }: OrchestratorMcpThreadReadItem,
): OrchestratorMcpThreadReadItem {
  return {
    ...item,
    ...(visibility === "local" ? {} : { visibility }),
    ...(sourceThreadId === threadId ? {} : { sourceThreadId }),
    ...(status === "completed" ? {} : { status }),
    // The command fields hold this text without its "$ " and separating newline.
    ...(item.commandInput || item.commandOutput ? {} : { text }),
    ...withoutUnset({ messageId, createdBy, creationSource, title, textTruncated }),
  };
}

/**
 * A thread read for the caller. As for {@link threadListRowFor}, only a thread's agent gets the
 * short one. A forward read that reaches the end keeps the thread's details: agents catch up on a
 * running thread that way.
 */
export function threadReadPageFor(
  scope: Pick<McpInvocationScope, "thread">,
  input: Pick<
    OrchestratorMcpThreadReadInput,
    "itemId" | "afterPosition" | "beforePosition" | "contentEvidence"
  >,
  read: OrchestratorMcpThreadReadPage,
): OrchestratorMcpThreadReadPage {
  if (scope.thread === undefined || input.contentEvidence !== undefined) return read;
  const { threadId, title, link, itemCount = 0 } = read.thread;
  const laterPage =
    input.itemId !== undefined ||
    (input.beforePosition === undefined
      ? (input.afterPosition ?? -1) >= 0 && read.hasMore
      : input.beforePosition < itemCount);
  return {
    ...read,
    thread: laterPage ? { threadId, title, ...(link === undefined ? {} : { link }) } : read.thread,
    items: read.items.map((item) => agentReadItem(threadId, item)),
  };
}

function detailActiveRunId(
  shell: OrchestrationV2ThreadShell,
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): RunId | null {
  if (shell.activeRunId !== null) return shell.activeRunId;
  if (shell.activityRunStatus !== "waiting") return null;
  if (shell.status === "waiting") return shell.latestRunId;
  return (
    projection.runs
      .filter((run) => run.status === "waiting")
      .toSorted((left, right) => right.ordinal - left.ordinal)[0]?.id ?? null
  );
}

function threadDetailPullRequests(
  links: OrchestrationV2ThreadShell["pullRequests"],
  firstPage: boolean,
): Pick<OrchestratorMcpThreadDetail, "pullRequests" | "pullRequestCount" | "openPullRequestCount"> {
  const summary = threadPullRequests(links, firstPage);
  if ((summary.pullRequestCount ?? 0) === 0) return {};
  if (!firstPage || (summary.openPullRequestCount ?? 0) === 0) {
    return { pullRequestCount: summary.pullRequestCount };
  }
  return summary;
}

function threadDetail(
  scope: McpInvocationScope,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "runtimeRequests" | "providerTurns"
  >,
  runCount: number,
  itemCount: number,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  firstPage: boolean,
): OrchestratorMcpThreadDetail {
  const pendingQuestionRequestIds = liveQuestionRequestIds(projection);
  const backgroundWork = threadBackgroundWork(shell);
  return {
    threadId: projection.thread.id,
    ...(shell.goal === undefined
      ? {}
      : { goal: shell.goal, goalSource: "provider_projection" as const }),
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    link: threadLinkFor(scope, projection.thread.id, projection.thread.title),
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    status: listedThreadStatus(shell),
    latestRunId: shell.latestRunId,
    ...(shell.lastErrorClass == null ? {} : { lastErrorClass: shell.lastErrorClass }),
    ...(scope.thread !== undefined || shell.lastErrorCode == null
      ? {}
      : { lastErrorCode: shell.lastErrorCode }),
    ...(shell.usageLimitResetAt == null ? {} : { usageLimitResetAt: shell.usageLimitResetAt }),
    activeRunId: detailActiveRunId(shell, projection),
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    threadMessagesBlocked: projection.thread.threadMessagesBlocked ?? false,
    linkedPullRequest: projection.thread.linkedPullRequest ?? null,
    ...threadDetailPullRequests(projection.thread.pullRequests, firstPage),
    titleRegeneration:
      projection.thread.titleRegeneration === undefined ||
      projection.thread.titleRegeneration === null
        ? null
        : {
            requestId: projection.thread.titleRegeneration.requestId,
            startedAt: DateTime.formatIso(projection.thread.titleRegeneration.startedAt),
          },
    ...(projection.thread.lastTitleRegeneration == null
      ? {}
      : {
          lastTitleRegeneration: {
            ...projection.thread.lastTitleRegeneration,
            completedAt: DateTime.formatIso(projection.thread.lastTitleRegeneration.completedAt),
          },
        }),
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    parentThreadId: projection.thread.lineage.parentThreadId,
    relationshipToParent: projection.thread.lineage.relationshipToParent,
    ...orchestratorMcpThreadReadOnly(projection.thread),
    ...orchestratorMcpThreadMovedTo(projection.thread),
    ...(projection.thread.delegatedFrom == null
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    runCount,
    itemCount,
    pendingRequestCount: projection.runtimeRequests.filter(
      (request) => request.status === "pending",
    ).length,
    ...(pendingQuestionRequestIds.length === 0 ? {} : { pendingQuestionRequestIds }),
    archived: projection.thread.archivedAt !== null,
    ...threadSettlement(projection.thread),
    ...threadSnooze(shell, nowMs),
    ...(shell.pinnedAt != null ? { pinned: true } : {}),
    ...(scope.threadGroups === true && shell.group ? { group: shell.group } : {}),
    ...(backgroundWork.blockedOnThreadWait ? { blockedOnThreadWait: true } : {}),
    // Jones: a known roster, even an empty one, publishes its completion hold; an unknown
    // roster stays absent.
    ...(backgroundWork.pendingBackgroundTasks === undefined
      ? {}
      : {
          pendingBackgroundTasks: backgroundWork.pendingBackgroundTasks,
          backgroundHoldsCompletion: backgroundWork.backgroundHoldsCompletion,
          pendingBackgroundTasksTruncated: backgroundWork.pendingBackgroundTasksTruncated,
        }),
    createdAt: DateTime.formatIso(projection.thread.createdAt),
    updatedAt: DateTime.formatIso(projection.thread.updatedAt),
  };
}

function runExecutedModel(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: Pick<OrchestrationV2Run, "activeAttemptId"> | undefined,
): string | null {
  return run === undefined
    ? null
    : (latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.model ?? null);
}

function threadRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  run: OrchestrationV2Run,
): OrchestratorMcpThreadRun {
  const executedModel = runExecutedModel(projection, run);
  return {
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    ...(executedModel === null ? {} : { executedModel }),
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// Thread reads show a webhook's signing secret as withheld.

const asRecord = (value: unknown) =>
  typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : null;

function withoutWebhookSigningSecret(toolInput: unknown): unknown {
  const input = asRecord(toolInput);
  const schedule = asRecord(input?.schedule);
  const signature = asRecord(schedule?.signature);
  if (typeof signature?.secret !== "string") return toolInput;
  return { ...input, schedule: { ...schedule, signature: { ...signature, secret: WITHHELD } } };
}

const COMMAND_PREFIX = "$ ";

function turnItemText(item: OrchestrationV2TurnItem, savedHtml?: string): string | null {
  switch (item.type) {
    case "notification":
      return [item.summary, item.detail].filter((part) => part !== undefined).join("\n");
    case "user_message":
      return expandAssistantCitationsForProvider(item.text);
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request": {
      if (item.questionAnswer === undefined) return jsonText(item.questions);
      const attachmentsByQuestionId = Object.fromEntries(
        Object.entries(item.questionAnswer.attachmentsByQuestionId).flatMap(
          ([questionId, attachments]) =>
            attachments === undefined || attachments.length === 0
              ? []
              : [
                  [
                    questionId,
                    attachments.map(({ type, id, name, mimeType, sizeBytes }) => ({
                      type,
                      id,
                      name,
                      mimeType,
                      sizeBytes,
                    })),
                  ],
                ],
        ),
      );
      return jsonText({
        answers: item.questionAnswer.answers,
        ...(Object.keys(attachmentsByQuestionId).length === 0 ? {} : { attachmentsByQuestionId }),
        questions: item.questions,
      });
    }
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [COMMAND_PREFIX + item.input, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return [item.prompt ?? item.requestKind, item.reason]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "checkpoint":
      return jsonText(item.files);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "secret_request":
      return `Asked the user for ${item.label}: ${item.secretStatus}.`;
    case "feedback_request":
      return `Asked the user to approve a ${item.preview.kind} report about ${item.preview.subject} for the T3 team: ${item.feedbackStatus}.`;
    case "link_request":
      return item.linkStatus === "linked"
        ? `Linked ${item.linkedLabel ?? item.url ?? "an environment"} (${item.linkedAccess}).`
        : `Asked the user to link ${item.url ?? "an environment"}: ${item.linkStatus}.`;
    case "handoff_request":
      return `Thread move request: ${item.handoffStatus}${
        item.failure === undefined ? "." : `, but the move failed: ${item.failure}`
      }`;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return jsonText({
        toolName: item.toolName,
        input: withoutWebhookSigningSecret(item.input),
        output: item.output,
        outputExpired: item.outputExpired,
        savedHtml,
      });
  }
}

/** A cut inside a surrogate pair would leave half an emoji on each page. */
function textPageEnd(text: string | null, offset: number, maxChars: number): number {
  const end = offset + maxChars;
  if (text === null || end >= text.length) return end;
  const last = text.charCodeAt(end - 1);
  if (last < 0xd800 || last > 0xdbff) return end;
  return end - 1 > offset ? end - 1 : end + 1;
}

function textPageStart(text: string | null, offset: number): number {
  if (text === null || offset <= 0 || offset >= text.length) return offset;
  const code = text.charCodeAt(offset);
  const prev = text.charCodeAt(offset - 1);
  return code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff ? offset - 1 : offset;
}

function commandPage(
  { inputEnd, hasOutput }: { readonly inputEnd: number; readonly hasOutput: boolean },
  text: string,
  offset: number,
  end: number,
) {
  return {
    commandInput: text.slice(Math.max(offset, COMMAND_PREFIX.length), Math.min(end, inputEnd)),
    ...(hasOutput && end > inputEnd
      ? { commandOutput: text.slice(Math.max(offset, inputEnd + 1), end) }
      : {}),
  };
}

// A single large item can take many budget probes. Format and redact the full source once.
function prepareTimelineItem(input: {
  readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
  readonly savedHtml?: string | undefined;
  readonly maxChars: number;
  readonly textOffset?: number;
  readonly pastedTextSources: string;
  readonly messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>;
  readonly cancellations: RequestCancellations | undefined;
}) {
  const { item } = input.row;
  const itemText = turnItemText(item, input.savedHtml);
  const text =
    itemText === null ? null : withoutWebhookUrlToken(itemText + input.pastedTextSources);
  const offset = textPageStart(text, input.textOffset ?? 0);
  const description =
    offset === 0 && item.type === "command_execution" && item.description !== undefined
      ? withoutWebhookUrlToken(item.description)
      : undefined;
  const command =
    item.type === "command_execution"
      ? {
          // The legacy cursor counts "$ " and the separating newline, after redaction.
          inputEnd: COMMAND_PREFIX.length + withoutWebhookUrlToken(item.input).length,
          hasOutput: item.output !== undefined,
        }
      : undefined;
  return { input, text, offset, description, command };
}

function timelineItem(
  source: ReturnType<typeof prepareTimelineItem>,
  maxChars = source.input.maxChars,
): OrchestratorMcpThreadTimelineItem {
  const { input, text, offset, description, command } = source;
  const end = textPageEnd(text, offset, maxChars);
  const textTruncated = text !== null && text.length > end;
  const operation =
    input.row.item.type === "file_change" ? fileChangeOperation(input.row.item) : undefined;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message =
    messageId === null
      ? undefined
      : input.messagesByThreadId
          .get(input.row.sourceThreadId)
          ?.find((candidate) => candidate.id === messageId);
  const cancellation =
    input.row.item.type === "user_input_request" && input.row.item.status === "cancelled"
      ? input.cancellations?.get(input.row.item.requestId)
      : undefined;
  const descriptionEnd = textPageEnd(description ?? null, 0, maxChars);
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    ...(input.row.item.type === "subagent" ? { subagentId: input.row.item.subagentId } : {}),
    runId: input.row.item.runId,
    messageId,
    createdBy:
      message === undefined ? null : idleCompactionOf(message) ? "system" : message.createdBy,
    creationSource: message?.creationSource ?? null,
    ...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    ...projectThreadTimelineAttachments(
      message?.attachments,
      THREAD_READ_ITEM_ATTACHMENT_MAX_BYTES,
    ),
    ...(cancellation?.threadId === input.row.sourceThreadId
      ? { cancellation: cancellation.cancellation }
      : {}),
    type: input.row.item.type,
    ...(operation === undefined ? {} : { fileOperation: operation }),
    status: input.row.item.status,
    title: input.row.item.title,
    ...(description === undefined
      ? {}
      : { commandDescription: description.slice(0, descriptionEnd) }),
    ...(description !== undefined && description.length > descriptionEnd
      ? { commandDescriptionTruncated: true }
      : {}),
    text: text === null ? null : text.slice(offset, end),
    ...(command !== undefined && text !== null ? commandPage(command, text, offset, end) : {}),
    textTruncated,
    ...(textTruncated ? { nextTextOffset: end } : {}),
    updatedAt: DateTime.formatIso(input.row.item.updatedAt),
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** The longest prefix length in [low, high] that `fits`, or `low - 1`. */
function longestFitting(low: number, high: number, fits: (length: number) => boolean): number {
  let best = low - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** The item with its text cut, and an oversized title too, until its JSON fits `maxBytes`. */
function timelineItemWithin(
  source: ReturnType<typeof prepareTimelineItem>,
  maxBytes: number,
  itemBytes: (item: OrchestratorMcpThreadTimelineItem) => number,
): OrchestratorMcpThreadTimelineItem {
  const { input } = source;
  const longestText = (title: string | null) => {
    const withText = (maxChars: number) => ({ ...timelineItem(source, maxChars), title });
    const chars = longestFitting(2, input.maxChars - 1, (n) => itemBytes(withText(n)) <= maxBytes);
    return withText(Math.max(chars, 1));
  };
  const item = longestText(input.row.item.title);
  const title = item.title;
  if (title === null || itemBytes(item) <= maxBytes) return item;
  // Half the budget for the title keeps `textOffset` pages of the text useful.
  const cutTitle = (chars: number) =>
    title.slice(0, chars === 0 ? 0 : textPageEnd(title, 0, chars));
  const titleChars = longestFitting(
    1,
    title.length - 1,
    (n) => itemBytes({ ...item, title: cutTitle(n) }) <= maxBytes / 2,
  );
  return longestText(cutTitle(Math.max(titleChars, 0)));
}

/**
 * The items, read from the end the caller pages toward, whose result fits
 * THREAD_RESULT_MAX_BYTES as `pageFor` returns it; `start` is the first kept index. Never empty
 * for a non-empty page.
 */
function timelineItemsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadReadResult, "items">,
  inputs: ReadonlyArray<Parameters<typeof prepareTimelineItem>[0]>,
  newestFirst: boolean,
  pageFor: (read: OrchestratorMcpThreadReadResult) => OrchestratorMcpThreadReadPage,
): { readonly items: Array<OrchestratorMcpThreadTimelineItem>; readonly start: number } {
  // An oversized envelope (say, a huge thread title) must not starve items to one char per read.
  const emptyBytes = jsonBytes(pageFor({ ...envelope, items: [] }));
  const budget = Math.max(THREAD_RESULT_MAX_BYTES - emptyBytes, THREAD_RESULT_MAX_BYTES / 2);
  const itemBytes = (item: OrchestratorMcpThreadTimelineItem) =>
    jsonBytes(pageFor({ ...envelope, items: [item] }).items[0]);
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let bytes = 0;
  for (const input of newestFirst ? inputs.toReversed() : inputs) {
    const source = prepareTimelineItem(input);
    const item = timelineItem(source);
    bytes += itemBytes(item) + (items.length === 0 ? 0 : 1);
    if (bytes <= budget) {
      items.push(item);
      continue;
    }
    if (items.length === 0) items.push(timelineItemWithin(source, budget, itemBytes));
    break;
  }
  return newestFirst
    ? { items: items.toReversed(), start: inputs.length - items.length }
    : { items, start: 0 };
}

/**
 * How many leading rows of a thread list page fit THREAD_RESULT_MAX_BYTES. Never zero for a
 * non-empty page, so paging always moves on.
 */
function threadListRowsWithinBudget(
  envelope: Omit<OrchestratorMcpThreadListResult, "threads" | "nextCursor">,
  rows: ReadonlyArray<OrchestratorMcpThreadListRow>,
): number {
  // The page ends with `null` or a cursor below `total`: count the wider of the two.
  let bytes = Math.max(
    jsonBytes({ ...envelope, threads: [], nextCursor: null }),
    jsonBytes({ ...envelope, threads: [], nextCursor: envelope.total }),
  );
  let count = 0;
  for (const row of rows) {
    bytes += jsonBytes(row) + (count === 0 ? 0 : 1);
    if (count > 0 && bytes > THREAD_RESULT_MAX_BYTES) break;
    count += 1;
  }
  return count;
}

const make = Effect.gen(function* () {
  const guardState = yield* pendingGuardHolds;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const dependencySql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const sql = Option.getOrUndefined(dependencySql);
  const tablePresence = sql === undefined ? undefined : makeJonesTablePresence(sql);
  const resultDependencies =
    sql !== undefined && tablePresence !== undefined
      ? makeDependencyStore(sql, tablePresence)
      : undefined;
  const requestCancellations =
    sql !== undefined && tablePresence !== undefined
      ? makeCancellationStore(sql, tablePresence)
      : undefined;
  const observe = yield* HistoryReads.HistoryReads;
  const random = yield* SecureRandom.SecureRandom;
  const linkedThreads = yield* Effect.serviceOption(LinkedThreads.LinkedThreads);
  const readSideChatRender = yield* makeSideChatRenderReader;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const sendIngress = yield* SendIngress.make(threadManagement);
  const attachmentForwarding = Option.getOrUndefined(
    yield* Effect.serviceOption(AttachmentForwarding.ThreadAttachmentForwarding),
  );
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const hostAdmission = yield* HostStartAdmissionBroker.HostStartAdmissionBroker;
  const autoAccountRouter = yield* makeMcpAutoAccountSelector;
  const accountRoutingControl = Option.getOrUndefined(
    yield* Effect.serviceOption(AccountRoutingControlService),
  );
  const routingAdvisory = (
    thread: Parameters<AccountRoutingControlService["Service"]["advisory"]>[0],
  ) =>
    accountRoutingControl?.advisory(thread).pipe(Effect.orElseSucceed(() => ({}))) ??
    Effect.succeed({});
  const delegatedTaskLanes = yield* KeyedLock.make<CommandId>();

  const requireProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read project ${projectId}: ${error.message}`),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(failure("invalid_request", `Project ${projectId} was not found.`)),
          onSome: Effect.succeed,
        }),
      ),
    );

  const projectDefaultModelSelection = Effect.fn(
    "OrchestratorMcpService.projectDefaultModelSelection",
  )(function* (project: Effect.Success<ReturnType<typeof requireProject>>) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const selection = replaceHiddenModel(
      { settings, providers: yield* providerRegistry.getProviders },
      project.id,
      resolveProjectSettings(settings, project.id, project).settings.defaultModelSelection,
    );
    if (selection === null)
      return yield* failure(
        "invalid_request",
        `Project ${project.id} has no default model, so this caller cannot pick one for it.`,
      );
    return selection;
  });
  const secretRequests = yield* SecretRequests.SecretRequests;

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("orchestration")
      ? Effect.void
      : Effect.fail(
          failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          ),
        );

  const loadThreadRecords = <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    threadManagement
      .getThreadRecords(threadId, fields, filter)
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );

  // Runs on every MCP call, and long threads hold thousands of records; callers need only active runs.
  const loadCallerRecords = <K extends "runs">(threadId: ThreadId, fields: ReadonlyArray<K>) =>
    loadThreadRecords(threadId, fields, {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    }).pipe(Effect.mapError((error) => ToolFailures.atStage(error, "caller")));

  // A dispatcher thread holds thousands of tasks, each with its full prompt; read only the ones named.
  const loadTasks = (threadId: ThreadId, taskIds: ReadonlyArray<NodeId>) =>
    threadManagement.getThreadRecords(threadId, ["subagents"], { subagentIds: taskIds }).pipe(
      Effect.map(({ subagents }) => subagents),
      Effect.mapError((error) =>
        failure("orchestration_error", `Unable to read thread ${threadId}: ${errorMessage(error)}`),
      ),
    );

  const loadCaller = Effect.fn("OrchestratorMcpService.loadCaller")(function* <K extends "runs">(
    scope: McpInvocationScope,
    fields: ReadonlyArray<K>,
  ) {
    yield* requireCapability(scope);
    if (scope.thread === undefined) {
      return {
        parent: undefined,
        limits: clientModeCeiling(scope.client),
      } as const;
    }
    const parent = yield* loadCallerRecords(scope.thread.threadId, fields);
    return {
      parent,
      limits: {
        runtimeMode: parent.thread.runtimeMode,
        interactionMode: parent.thread.interactionMode,
      },
    } as const;
  });

  const loadThreadCaller = Effect.fn("OrchestratorMcpService.loadThreadCaller")(function* (
    scope: McpInvocationScope,
    operation: string,
  ) {
    yield* requireCapability(scope);
    const threadScope = yield* requireThreadScope(scope, operation);
    const parent = yield* loadCallerRecords(threadScope.thread.threadId, ["runs"]);
    return { scope: threadScope, parent } as const;
  });

  const resolveProjectTarget = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread"> | undefined,
    projectId: ProjectId | undefined,
    missing = targetRequired(scope, "projectId"),
  ) =>
    projectId !== undefined
      ? Effect.succeed(projectId)
      : parent !== undefined
        ? Effect.succeed(parent.thread.projectId)
        : Effect.fail(missing);

  const loadTargetThread = Effect.fn("OrchestratorMcpService.loadTargetThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    turnItemId?: TurnItemId,
  ) {
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadRecordFailure("target")));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        `Thread ${threadId} was not found.`,
      );
    }
    return yield* threadManagement
      .getProjectThreadRecords(
        { projectId: shell.projectId, threadId },
        turnItemId === undefined ? [] : ["turnItems"],
        turnItemId === undefined ? undefined : { turnItemId },
      )
      .pipe(Effect.mapError(threadManagementFailure));
  });

  const loadScopedThread = Effect.fn("OrchestratorMcpService.loadScopedThread")(function* <
    K extends "runs",
  >(scope: McpInvocationScope, threadId: ThreadId, callerFields: ReadonlyArray<K>) {
    const caller = yield* loadCaller(scope, callerFields);
    // Only the thread row: the caller's own record holds just its active runs.
    const target: Pick<OrchestrationV2ThreadProjection, "thread"> =
      caller.parent !== undefined && threadId === caller.parent.thread.id
        ? caller.parent
        : yield* loadTargetThread(scope, threadId);
    return { ...caller, target } as const;
  });

  /** Cross-thread writes require a live caller run; stale session credentials cannot authorize them. */
  const assertLiveCallerForOtherThread = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    target: Pick<OrchestrationV2ThreadProjection, "thread">,
  ) =>
    parent === undefined || target.thread.id === parent.thread.id
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCallerForOtherProject = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined,
    projectId: ProjectId,
  ) =>
    parent === undefined || projectId === parent.thread.projectId
      ? Effect.void
      : assertLiveCaller(scope, parent);

  const assertLiveCaller = (
    scope: McpInvocationScope,
    parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  ) => {
    const notActive = failure(
      "parent_not_active",
      "The calling provider no longer owns an active thread run.",
    );
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (parent.thread.archivedAt === null && activeRun === undefined) {
      // Decide from this one fresh snapshot: a run may have started since `parent` was read.
      return threadManagement.getThreadShell(parent.thread.id).pipe(
        Effect.mapError(threadRecordFailure("caller")),
        Effect.flatMap((shell) =>
          isLiveCallerShell(shell, scope.thread?.providerInstanceId)
            ? Effect.void
            : Effect.fail(notActive),
        ),
      );
    }
    return parent.thread.archivedAt !== null ||
      activeRun === undefined ||
      activeRun.providerInstanceId !== scope.thread?.providerInstanceId
      ? Effect.fail(notActive)
      : Effect.void;
  };

  // A background subagent keeps calling tools after the run that started it settles. Its
  // delegations join that latest run, whose completion cohort wakes the thread once they finish.
  const backgroundSubagentRun = Effect.fn("OrchestratorMcpService.backgroundSubagentRun")(
    function* (scope: McpInvocationScope, threadId: ThreadId) {
      const shell = yield* threadManagement
        .getThreadShell(threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      if (
        shell?.activeRunId !== null ||
        shell.latestRunId === null ||
        !isLiveCallerShell(shell, scope.thread?.providerInstanceId)
      ) {
        return undefined;
      }
      const { runs } = yield* loadThreadRecords(threadId, ["runs"], {
        runIds: [shell.latestRunId],
      });
      return runs[0];
    },
  );

  const loadReadableThread = Effect.fn("OrchestratorMcpService.loadReadableThread")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    runLimit: number,
  ) {
    const { parent } = yield* loadCaller(scope, []);
    const exactShell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadRecordFailure("target")));
    const candidate = exactShell === null ? readableDelegatedTaskId(threadId) : null;
    const shell =
      candidate === null
        ? exactShell
        : yield* threadManagement
            .getThreadShell(candidate)
            .pipe(Effect.mapError(threadRecordFailure("target")));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        threadManagement,
        scope,
        threadId,
        // Handoff sources of every version match this exact text when an import never landed.
        scope.client?.linked === true && isMovedThreadId(threadId)
          ? `Thread ${threadId} is no longer available.`
          : `Thread ${threadId} was not found.`,
      );
    }
    const input = { projectId: shell.projectId, threadId: shell.id };
    // Acknowledging a caller's child-task result matches it against every run and transfer.
    if (
      parent !== undefined &&
      shell.lineage.parentThreadId === parent.thread.id &&
      shell.lineage.relationshipToParent === "subagent"
    ) {
      const target = yield* threadManagement
        .getProjectThreadRecords(
          input,
          ["runs", "providerTurns", "runtimeRequests", "contextTransfers"],
          { runtimeRequestStatuses: ["pending"] },
        )
        .pipe(Effect.mapError(threadManagementFailure));
      return { parent, target, shell, runCount: target.runs.length } as const;
    }
    // Long threads hold thousands of runs; the read shows only the recent and active ones.
    const [records, runCount] = yield* Effect.all([
      threadManagement.getProjectThreadRecords(input, ["runs", "runtimeRequests"], {
        latestRunLimit: runLimit,
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        runtimeRequestStatuses: ["pending"],
      }),
      threadManagement.getRunCount(shell.id),
    ]).pipe(Effect.mapError(threadRecordFailure("target")));
    const { providerTurns } =
      records.runs.length === 0
        ? { providerTurns: [] }
        : yield* threadManagement
            .getProjectThreadRecords(input, ["providerTurns"], {
              providerTurnAttemptIds: records.runs.flatMap((run) => run.activeAttemptId ?? []),
            })
            .pipe(Effect.mapError(threadManagementFailure));
    const target = { ...records, providerTurns, contextTransfers: [] };
    return { parent, target, shell, runCount } as const;
  });

  const dispatcher = yield* Effect.serviceOption(DispatcherSlotService);
  const loadProviders = providerRegistry.getProviders;

  /** The folder the composer's model picker scans for this thread. */
  const parentWorkspaceCwd = (parent: Pick<OrchestrationV2ThreadProjection, "thread">) =>
    parent.thread.worktreePath
      ? Effect.succeed(parent.thread.worktreePath)
      : projects.getById(parent.thread.projectId).pipe(
          Effect.map((project) =>
            Option.getOrUndefined(Option.map(project, ({ workspaceRoot }) => workspaceRoot)),
          ),
          Effect.orElseSucceed(() => undefined),
        );

  const scanWorkspace = (
    instanceId: ServerProvider["instanceId"],
    cwd: string,
    options?: { readonly fresh?: boolean; readonly modelsOnly?: boolean },
  ) =>
    projects
      .workspaceScanDirectory(cwd)
      .pipe(
        Effect.flatMap((scanCwd) =>
          providerRegistry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd, ...options }),
        ),
      );

  const loadOrchestrationCapableInstanceIds = () =>
    providerAdapters.list().pipe(Effect.map((instanceIds) => new Set(instanceIds)));

  /** Background agents miss foreground-only health probes; re-probe once before refusing. */
  const assertTargetEnabledForProject = (
    parent: Pick<OrchestrationV2ThreadProjection, "thread">,
    commandId: CommandId,
    target: ResolvedTarget,
  ) =>
    threadManagement
      .assertProviderInstanceEnabled({
        projectId: parent.thread.projectId,
        commandId,
        instanceId: target.modelSelection.instanceId,
      })
      .pipe(Effect.mapError(threadManagementFailure));

  const resolveTargetRechecking = (
    input: Parameters<typeof resolveTarget>[0] & { readonly cwd: string | undefined },
  ) => {
    const instanceId =
      input.target?.providerInstanceId ??
      (input.target?.driverKind === undefined
        ? input.parent.thread.modelSelection.instanceId
        : undefined);
    const resolved = resolveTarget({
      ...input,
      providers: withWorkspaceModels(input.providers, input.cwd),
    });
    if (instanceId === undefined) return resolved;
    const cwd = input.cwd;
    return resolved.pipe(
      // The folder can offer options, such as its own agents, that the machine's models lack.
      Effect.catchIf(
        (error) => error.code === "invalid_request" && input.target?.options !== undefined,
        (error) =>
          cwd === undefined
            ? Effect.fail(error)
            : scanWorkspace(instanceId, cwd, { modelsOnly: true }).pipe(
                Effect.flatMap((providers) =>
                  resolveTarget({ ...input, providers: withWorkspaceModels(providers, cwd) }),
                ),
              ),
      ),
      Effect.catchIf(
        (error) => error.code === "provider_unavailable" || error.code === "model_unavailable",
        () =>
          (input.cwd === undefined
            ? providerRegistry.refreshInstance(instanceId)
            : providerRegistry
                .refreshInstance(instanceId)
                .pipe(Effect.andThen(scanWorkspace(instanceId, input.cwd)))
          ).pipe(
            Effect.flatMap((providers) =>
              resolveTarget({ ...input, providers: withWorkspaceModels(providers, input.cwd) }),
            ),
          ),
      ),
    );
  };

  /**
   * The user's top starred model on this instance, else their top visible model. With every model
   * hidden it falls back to the provider's first model, as before, rather than refusing the call.
   */
  const instanceDefaultModel = Effect.fn("OrchestratorMcpService.instanceDefaultModel")(function* (
    provider: ServerProvider,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
    );
    const starred = new Set(
      (settings.favorites ?? [])
        .filter((favorite) => favorite.provider === provider.instanceId)
        .map((favorite) => resolveModelFavoriteSlug([provider], favorite)),
    );
    const models = visibleModels(
      provider,
      settings.providerModelPreferences?.[provider.instanceId],
    );
    return (models.find((model) => starred.has(model.slug)) ?? models[0] ?? provider.models[0])
      ?.slug;
  });

  const resolveTarget = Effect.fn("OrchestratorMcpService.resolveTarget")(function* (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly projectId?: ProjectId;
    readonly inheritOptions?: false;
  }): Effect.fn.Return<ResolvedTarget, OrchestratorMcpFailure> {
    const requestedInstanceId = input.target?.providerInstanceId;
    const requestedDriver = input.target?.driverKind;
    const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
    let instanceId = requestedInstanceId;

    if (instanceId === undefined && requestedDriver !== undefined) {
      const candidates = input.providers.filter(
        (provider) =>
          provider.driver === requestedDriver &&
          orchestrationCapableInstanceIds.has(provider.instanceId),
      );
      if (candidates.length === 0) {
        return yield* failure(
          "provider_unavailable",
          `No V2 provider adapter is registered for driver ${requestedDriver}.`,
        );
      }
      const healthyCandidates = candidates.filter(
        (candidate) => providerConstraints(candidate, true).length === 0,
      );
      const inheritedCandidate = healthyCandidates.find(
        (candidate) => candidate.instanceId === input.parent.thread.modelSelection.instanceId,
      );
      const orderedCandidates = [
        ...(inheritedCandidate === undefined ? [] : [inheritedCandidate]),
        ...healthyCandidates.filter((candidate) => candidate !== inheritedCandidate),
      ];
      for (const candidate of orderedCandidates) {
        const enabledForProject = yield* threadManagement.isProviderInstanceEnabledForProject({
          projectId: input.projectId ?? input.parent.thread.projectId,
          instanceId: candidate.instanceId,
        });
        if (enabledForProject) {
          instanceId = candidate.instanceId;
          break;
        }
      }
      if (instanceId === undefined) {
        return yield* failure(
          "provider_unavailable",
          healthyCandidates.length === 0
            ? `No available V2 provider instance for driver ${requestedDriver}.`
            : `No instance of driver ${requestedDriver} is enabled for this project.`,
        );
      }
    }
    instanceId ??= input.parent.thread.modelSelection.instanceId;

    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) {
      return yield* failure(
        "provider_unavailable",
        `Provider instance ${instanceId} is not registered.`,
      );
    }
    if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
      return yield* failure(
        "invalid_request",
        `Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`,
      );
    }
    const constraints = providerConstraints(
      provider,
      orchestrationCapableInstanceIds.has(provider.instanceId),
    );
    if (constraints.length > 0) {
      return yield* failure(
        "provider_unavailable",
        `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`,
      );
    }

    const inheritedSelection = input.parent.thread.modelSelection;
    const requestedModel = input.target?.model;
    const antigravityTarget =
      requestedModel === undefined ? undefined : antigravitySuffixedModel(provider, requestedModel);
    const model =
      antigravityTarget?.model ??
      requestedModel ??
      (instanceId === inheritedSelection.instanceId
        ? inheritedSelection.model
        : yield* instanceDefaultModel(provider));
    if (model === undefined) {
      return yield* failure(
        "model_unavailable",
        `Provider ${instanceId} has no model available for inheritance.`,
      );
    }
    const optionCatalogModel =
      requestedModel === undefined
        ? undefined
        : modelCatalogSwitchedByOptions(provider, model, input.target?.options);
    if (requestedModel !== undefined && optionCatalogModel === undefined) {
      yield* requireAdvertisedModel(provider, model);
    }
    const advertised = advertisedModel(provider, model);
    const descriptors = (advertised ?? optionCatalogModel)?.capabilities?.optionDescriptors;
    const validatedOptions = validateModelOptions(
      provider,
      model,
      input.target?.options,
      optionCatalogModel,
    );
    const requestedOptions = yield* validatedOptions;
    yield* refuseAgentModePick({
      callerRuntimeMode: input.parent.thread.runtimeMode,
      picked: requestedOptions,
      descriptors: descriptors ?? [],
      held:
        instanceId === input.parent.thread.modelSelection.instanceId
          ? input.parent.thread.modelSelection.options
          : undefined,
    });

    let options: ReadonlyArray<ProviderOptionSelection> | undefined;
    if (input.inheritOptions !== false && selectsModel(inheritedSelection, provider, model)) {
      options = knownOptions(
        normalizeLaunchOptions(descriptors, inheritedSelection.options),
        descriptors,
      );
    } else {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      options = savedModelOptions(
        resolveProjectSettings(settings, input.parent.thread.projectId).settings,
        provider,
        model,
      );
    }
    if (requestedOptions !== undefined || antigravityTarget !== undefined) {
      const selections = new Map(
        (requestedOptions?.length === 0 ? [] : (options ?? [])).map((selection) => [
          selection.id,
          selection,
        ]),
      );
      if (antigravityTarget !== undefined && requestedOptions?.length !== 0) {
        selections.set(antigravityTarget.thinking.id, antigravityTarget.thinking);
      }
      for (const selection of requestedOptions ?? []) {
        selections.set(selection.id, selection);
      }
      options = [...selections.values()];
    }
    // A parent on this model without a saved tier runs on the configured one, and its child matches it.
    if (!selectsModel(inheritedSelection, provider, model) || requestedOptions?.length === 0) {
      options = withoutUnrequestedFastTier(options, descriptors);
    }
    return {
      modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
      supportedRuntimeModes: provider.supportedRuntimeModes,
    };
  });

  const resolveAutoDelegatedTarget = Effect.fn("OrchestratorMcpService.resolveAutoDelegatedTarget")(
    function* (
      input: Parameters<typeof resolveTargetRechecking>[0],
      runtimeMode: RuntimeMode,
      interactionMode: ProviderInteractionMode,
      routing: {
        readonly modelSelection: RoutingLaunchSelection;
        readonly agentPinHint?: ModelSelection["instanceId"];
      },
      expectedWorkspace: AutoLaunchWorkspace,
    ) {
      const { target: requested, parent, projectId = parent.thread.projectId, cwd } = input;
      const { modelSelection } = routing;
      const representative =
        "instanceId" in modelSelection
          ? input.providers.find((provider) => provider.instanceId === modelSelection.instanceId)
          : undefined;
      if (
        representative !== undefined &&
        requested?.driverKind !== undefined &&
        representative.driver !== requested.driverKind
      )
        return yield* failure(
          "invalid_request",
          `Provider instance ${representative.instanceId} uses driver ${representative.driver}, not ${requested.driverKind}.`,
        );
      const orchestrationCapable = yield* loadOrchestrationCapableInstanceIds();
      const {
        modelSelection: selection,
        provider,
        binding,
        workspace,
      } = yield* autoAccountRouter.select({
        projectId,
        ...routing,
        runtimeMode,
        interactionMode,
        expectedWorkspace,
        ...(cwd === undefined ? {} : { cwd }),
        inheritedOptionsForCandidate: (provider) => {
          const inherited = parent.thread.modelSelection;
          const model = advertisedModel(provider, modelSelection.model);
          if (
            provider.instanceId !== inherited.instanceId ||
            (model?.slug ?? modelSelection.model) !==
              (advertisedModel(provider, inherited.model)?.slug ?? inherited.model)
          )
            return undefined;
          return inherited.options;
        },
        candidateAllowed: (provider, selection) => {
          const { instanceId } = provider;
          if (providerConstraints(provider, orchestrationCapable.has(instanceId)).length > 0)
            return false;
          const model = advertisedModel(provider, modelSelection.model);
          return (
            agentModePickProblem({
              callerRuntimeMode: parent.thread.runtimeMode,
              descriptors: model?.capabilities?.optionDescriptors ?? [],
              picked: selection.options,
              held:
                parent.thread.modelSelection.instanceId === instanceId
                  ? parent.thread.modelSelection.options
                  : undefined,
            }) === undefined
          );
        },
      });
      const target = yield* resolveTarget({
        ...input,
        inheritOptions: false,
        providers: [provider],
        target: {
          ...requested,
          providerInstanceId: selection.instanceId,
          model: selection.model,
          options: selection.options,
        },
      });
      return { ...target, binding, workspace };
    },
  );

  const requestKey = (clientRequestId: string | undefined): Effect.Effect<string> =>
    clientRequestId === undefined ? random.uuidV4() : Effect.succeed(clientRequestId);

  const readObservation = Effect.fn("OrchestratorMcpService.readObservation")(function* (
    scope: McpInvocationScope,
    threadId: ThreadId,
    originalRunId: RunId,
    includeProgress = true,
    questionSnapshot?: {
      readonly questions: RemoteTaskObservation["blockingQuestions"] | undefined;
    },
  ) {
    const records = yield* threadManagement
      .getThreadRecords(
        threadId,
        questionSnapshot === undefined
          ? ["runs", "messages", "runtimeRequests", "nodes"]
          : ["runs", "messages"],
        { messageRoles: ["user"] },
      )
      .pipe(Effect.mapError(threadManagementFailure));
    const original = records.runs.find((run) => run.id === originalRunId);
    const questions =
      questionSnapshot === undefined ? blockingQuestions(records) : questionSnapshot.questions;
    if (original === undefined || questions === undefined)
      return yield* failure(
        "orchestration_error",
        "The remote task observation has no exact run or question attribution.",
      );
    const latest = latestRemoteTaskResultRun(records, original);
    const latestStatus = latest === undefined ? null : taskStatusForRun(latest);
    return {
      schemaVersion: "t3.remote-task-observation/v1",
      environmentId: scope.environmentId,
      threadId,
      originalRunId,
      blockingQuestions: questions,
      ...(includeProgress
        ? {
            childProgress: {
              hasPendingChildRuns: hasPendingChildRuns(records, original),
              latestTerminalRunId: latest?.id ?? null,
              latestTerminalStatus:
                latestStatus !== null && isTerminalTaskStatus(latestStatus) ? latestStatus : null,
            },
          }
        : {}),
    } satisfies RemoteTaskObservation;
  });

  const taskNotFound = Effect.fn("OrchestratorMcpService.taskNotFound")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
  ): Effect.fn.Return<never, OrchestratorMcpFailure> {
    const owner = yield* threadManagement
      .findAppOwnedTaskThreadId(taskId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (owner !== null && owner !== scope.thread.threadId) {
      return yield* failure(
        "task_not_found",
        `Delegated task ${taskId} belongs to thread ${owner}, not thread ${scope.thread.threadId}. ` +
          "Only the thread that delegated a task can check or cancel it.",
      );
    }
    const { subagents } = yield* loadThreadRecords(scope.thread.threadId, ["subagents"], {
      omitSettledSubagents: true,
    });
    const open = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        (task.childThreadId !== null || task.remoteChild !== undefined || task.driver === "remote"),
    );
    const listed = open
      .slice(0, MAX_LISTED_TASKS)
      .map((task) => (task.title ? `${task.id} (${task.title})` : task.id))
      .join(", ");
    const more =
      open.length > MAX_LISTED_TASKS ? `, and ${open.length - MAX_LISTED_TASKS} more` : "";
    return yield* failure(
      "task_not_found",
      `No delegated task with id ${taskId} exists on thread ${scope.thread.threadId}. ` +
        (open.length === 0
          ? "This thread has no open delegated tasks."
          : `Open delegated tasks on this thread: ${listed}${more}.`),
    );
  });

  type TaskRead = "task_status" | "delegate_task" | "t3_thread_read";

  const acknowledgeTask = Effect.fn("OrchestratorMcpService.acknowledgeTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    source: TaskRead,
    replayOwnerRunId?: RunId,
  ) {
    const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
    const observingRun = ThreadManagementService.latestActiveRun({
      runs: parentProjection.runs.filter(
        (run) => run.providerInstanceId === scope.thread.providerInstanceId,
      ),
    });
    if (replayOwnerRunId !== undefined && observingRun?.id !== replayOwnerRunId) return;
    const acknowledge = threadManagement.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: stableCommandId({
        scope,
        requestKey: yield* requestKey(undefined),
        operation:
          source === "t3_thread_read" ? "thread-read-acknowledge" : "task-status-acknowledge",
      }),
      parentThreadId: scope.thread.threadId,
      taskId,
      observedByRunId: observingRun?.id ?? null,
      ...(replayOwnerRunId === undefined ? {} : { replayOwnerRunId }),
    });
    if (source === "task_status") {
      // Only the transport can tell us that the reply was written.
      if (scope.afterResponseSent === undefined) return;
      return yield* scope.afterResponseSent(
        acknowledge.pipe(
          Effect.asVoid,
          Effect.catch((error) =>
            Effect.logWarning("orchestrator-mcp.task-status.acknowledge-failed", {
              taskId,
              reason: error._tag,
            }),
          ),
        ),
      );
    }
    yield* acknowledge.pipe(
      Effect.mapError((error) =>
        failure(
          "orchestration_error",
          `Unable to acknowledge delegated task ${taskId}: ${errorMessage(error)}`,
        ),
      ),
    );
  });

  const loadOwnedTask = Effect.fn("OrchestratorMcpService.loadOwnedTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
  ) {
    const task = (yield* loadTasks(scope.thread.threadId, [taskId])).find(
      (candidate) =>
        candidate.id === taskId &&
        candidate.origin === "app_owned" &&
        candidate.threadId === scope.thread.threadId,
    );
    // A linked task awaiting admission there has no child yet, here or there.
    if (
      task === undefined ||
      (task.childThreadId === null && task.remoteChild === undefined && task.driver !== "remote")
    ) {
      return yield* taskNotFound(scope, taskId);
    }
    return task;
  });

  const readTask = Effect.fn("OrchestratorMcpService.readTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    {
      waitTimedOut = false,
      source,
      replayOwnerRunId,
    }: {
      readonly waitTimedOut?: boolean;
      readonly source?: TaskRead;
      readonly replayOwnerRunId?: RunId | undefined;
    } = {},
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    yield* requireCapability(scope);
    const task = yield* loadOwnedTask(scope, taskId);
    if (task.childThreadId === null) {
      return yield* readRemoteTask(scope, task, waitTimedOut, source);
    }
    const records = yield* threadManagement
      .getThreadRecords(
        task.childThreadId,
        [
          "runs",
          "messages",
          "contextTransfers",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "nodes",
        ],
        // Progress reads only active or undelivered tasks under the child.
        {
          messageRoles: ["user"],
          omitSettledLeafNodes: true,
          omitSettledSubagents: true,
          providerThreadsWithPendingBackgroundTasksOnly: true,
        },
      )
      .pipe(Effect.mapError(threadManagementFailure));
    const { limitedRunIds, subagents } = yield* threadManagement
      .delegatedWaitState(task.childThreadId, records)
      .pipe(Effect.mapError(threadManagementFailure));
    const childControls = { ...records, subagents };
    const { childRun, progress, followupRuns, taskResultRun } = delegatedTaskWork(
      childControls,
      task,
      limitedRunIds,
    );
    // A child that owes thread results is still waiting on that work.
    const dependencyDuty =
      resultDependencies === undefined
        ? false
        : (yield* resultDependencies
            .duties(task.childThreadId)
            .pipe(NodeSqliteClient.readOnly, Effect.mapError(unavailable))).outgoing > 0;
    const taskWorkState = dependencyDuty
      ? "waiting_for_children"
      : followupRuns === undefined
        ? progress.state
        : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
          ? "working"
          : delegatedTaskAwaitsWork(followupRuns, childControls)
            ? "waiting_for_children"
            : "result_available";
    const heldForRestart =
      task.result === null &&
      taskWorkState === "result_available" &&
      (yield* threadManagement
        .delegatedTaskResultPending(task.childThreadId, childRun?.delegatedTaskId)
        .pipe(Effect.mapError(threadManagementFailure)));
    const recoveredQuestion =
      taskResultRun !== undefined &&
      (yield* threadManagement
        .recoveredQuestionPending(task.childThreadId, taskResultRun, childControls.runtimeRequests)
        .pipe(Effect.mapError(threadManagementFailure)));
    const terminalRun = latestTerminalResultRun(
      childControls,
      childRun,
      heldForRestart ? taskResultRun : undefined,
    );
    const workState =
      task.result !== null ? "result_available" : heldForRestart ? "working" : taskWorkState;
    const runStatus = taskStatusForRun(taskResultRun ?? childRun);
    const status =
      task.result !== null
        ? taskStatusForRun(
            task.status === "completed" ||
              task.status === "failed" ||
              task.status === "cancelled" ||
              task.status === "interrupted"
              ? { status: task.status }
              : childRun,
          )
        : workState === "result_available"
          ? // A cancelled task's finished turn settles it as interrupted.
            task.cancelledRunId !== undefined && runStatus === "completed"
            ? "interrupted"
            : runStatus
          : workingTaskStatus(runStatus);
    // Fetch assistant transcript records only when deriving an unstored result or a distinct follow-up summary.
    const summaryRun =
      task.result === null && isTerminalTaskStatus(status) ? taskResultRun : undefined;
    const latestSummaryRun =
      canExposeTaskRunResult(terminalRun) &&
      terminalRun.id !== childRun?.id &&
      terminalRun.id !== summaryRun?.id
        ? terminalRun
        : undefined;
    const runsNeedingText = [summaryRun, latestSummaryRun].filter(
      (run): run is OrchestrationV2Run => run !== undefined,
    );
    // Only the task's own result looks back for its report, and only among its own runs.
    const reportRuns =
      task.result === null &&
      taskResultRun !== undefined &&
      runsNeedingText.some((run) => run.id === taskResultRun.id)
        ? delegatedTaskReportRuns(childControls, taskResultRun)
        : [];
    const resultRunIds = [...new Set([...runsNeedingText, ...reportRuns].map((run) => run.id))];
    const resultRecords =
      resultRunIds.length === 0
        ? { messages: [], turnItems: [] }
        : yield* threadManagement
            .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: resultRunIds,
              turnItemRunIds: resultRunIds,
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(threadManagementFailure));
    const resultText = (run: OrchestrationV2Run) =>
      subagentResultForRun(
        {
          providerTurns: childControls.providerTurns,
          messages: [...childControls.messages, ...resultRecords.messages],
          turnItems: resultRecords.turnItems,
          runs: run.id === taskResultRun?.id ? reportRuns : [],
        },
        run,
      ).text;
    const derivedResult = summaryRun === undefined ? task.result : resultText(summaryRun);
    const latestTerminalSummary =
      latestSummaryRun === undefined ? null : resultText(latestSummaryRun);
    const resultTransfers = childControls.contextTransfers.filter(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === task.childThreadId &&
        transfer.targetThreadId === scope.thread.threadId,
    );
    const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
      !canExposeTaskRunResult(run)
        ? null
        : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
          (run.id === childRun?.id
            ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
            : undefined) ??
          null);
    const resultTransfer = taskResultTransfer(scope.thread.threadId, childControls, task) ?? null;
    const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
    const resultContextTransferId = resultTransfer?.id ?? null;
    const latestTerminalResultContextTransferId = resultTransferForRun(terminalRun)?.id ?? null;
    const executionRun =
      task.result === null
        ? (taskResultRun ?? childRun)
        : (childControls.runs.find((run) => run.id === resultTransfer?.sourcePoint.runId) ??
          childRun);
    const modelSelection = executionRun?.modelSelection ??
      childControls.thread.modelSelection ?? {
        instanceId: task.providerInstanceId,
        model: task.model,
      };
    const nativeSession = yield* readTaskNativeSession(task, childControls).pipe(
      Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
      Effect.mapError(threadManagementFailure),
    );
    const hasPendingQuestion =
      !isTerminalTaskStatus(status) &&
      (recoveredQuestion ||
        childControls.runtimeRequests.some(
          (request) =>
            request.kind === "user_input" &&
            request.status === "pending" &&
            request.responseCapability.type === "live",
        ));
    const pendingApproval =
      isTerminalTaskStatus(status) || task.completionDelivery?.state === "disposed"
        ? null
        : pendingTaskApproval(childControls, task.id, childRun);
    const activeRun = ThreadManagementService.latestActiveRun({
      runs: followupRuns ?? childControls.runs,
    });
    const { liveness, lastEvidenceAt } = deriveLocalTaskLiveness({
      task,
      childLoaded: true,
      childRun,
      effectiveRun: taskResultRun ?? childRun,
      activeRun,
      status,
      workState,
      hasPendingQuestion,
      pendingApproval,
      childThreadUpdatedAt: childControls.thread.updatedAt,
      providerThreads: childControls.providerThreads,
      providerTurns: childControls.providerTurns,
      runtimeRequests: childControls.runtimeRequests,
    });
    const taskHostAdmission =
      !isTerminalTaskStatus(status) &&
      (status === "starting" || status === "queued" || childRun?.status === "preparing")
        ? yield* hostAdmission.getHoldStatus({
            threadId: task.childThreadId,
            runId: childRun?.id ?? null,
          })
        : undefined;
    const result = {
      taskId: task.id,
      childThreadId: task.childThreadId,
      link: formatThreadLink(
        { environmentId: scope.environmentId, threadId: task.childThreadId },
        childControls.thread.title,
      ),
      childRunId: childRun?.id ?? null,
      childNodeId: task.id,
      status,
      workState,
      liveness,
      lastEvidenceAt,
      hasPendingChildRuns: hasPendingChildRuns(childControls, childRun, limitedRunIds),
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      executedModel: runExecutedModel(childControls, executionRun),
      options: modelSelection.options ?? [],
      summary: derivedResult,
      ...(nativeSession === undefined ? {} : { nativeSession }),
      ...(taskHostAdmission === undefined ? {} : { hostAdmission: taskHostAdmission }),
      resultContextTransferId,
      latestTerminalRunId: terminalRun?.id ?? null,
      latestTerminalStatus:
        terminalStatus !== null && isTerminalTaskStatus(terminalStatus) ? terminalStatus : null,
      latestTerminalSummary: latestTerminalSummary === derivedResult ? null : latestTerminalSummary,
      latestTerminalResultContextTransferId:
        latestTerminalResultContextTransferId === resultContextTransferId
          ? null
          : latestTerminalResultContextTransferId,
      hasPendingQuestion,
      pendingApproval,
      waitTimedOut,
    } satisfies OrchestratorMcpDelegateTaskResult;
    const response: OrchestratorMcpDelegateTaskResult =
      endsTaskWait(result) ||
      task.completionDelivery?.state === "disposed" ||
      (isQuietFollowup(task, childControls.thread) && !followupWakesParent(childControls, task))
        ? result
        : { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
    if (
      source !== undefined &&
      isTerminalTaskStatus(status) &&
      task.completionDelivery?.state !== "acknowledged" &&
      task.completionDelivery?.state !== "disposed"
    ) {
      if (replayOwnerRunId === undefined || task.runId === replayOwnerRunId)
        yield* acknowledgeTask(scope, taskId, source, replayOwnerRunId);
    }
    if (resultRunIds.length > 0) observe?.("taskResultLookup", resultRecords.turnItems);
    return response;
  });

  /**
   * Blocks for `mode=wait`. A wait that ends without a terminal result, including an
   * interrupted tools/call, upgrades the wake so a later result still reaches the parent.
   */
  const awaitTask = Effect.fn("OrchestratorMcpService.awaitTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    wakePolicyRequestKey: string,
    requestedTimeoutMs: number | undefined,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
      effect,
    replayOwnerRunId?: RunId,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const timeoutMs = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(1, requestedTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );
    const upgradeWake = Effect.gen(function* () {
      if (
        replayOwnerRunId !== undefined &&
        !(yield* canObserveReplay(threadManagement, scope.thread.threadId, replayOwnerRunId))
      )
        return;
      yield* threadManagement.dispatch({
        type: "delegated_task.wake-policy",
        commandId: stableCommandId({
          scope,
          requestKey: wakePolicyRequestKey,
          operation: "delegate-task-wake-policy",
        }),
        parentThreadId: scope.thread.threadId,
        taskId,
        completionWake: "always",
        ...(replayOwnerRunId === undefined ? {} : { replayOwnerRunId }),
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
          taskId,
          outcome:
            error._tag === "OrchestratorCommandPreviouslyRejectedError"
              ? "previously_rejected"
              : "dispatch_failed",
          error,
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
          taskId,
          outcome: "defect",
          cause,
        }),
      ),
    );
    const delivered = (waited: Option.Option<OrchestratorMcpDelegateTaskResult>) =>
      Option.isSome(waited) && isTerminalTaskStatus(waited.value.status);
    // The finalizer runs uninterruptibly, and only the wait and the fallback read are
    // restored, so a cancel just before or after the wait still upgrades without the read
    // acknowledging a result the caller never receives.
    const waited = yield* restore(waitForTask(scope, taskId, timeoutMs, replayOwnerRunId)).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && delivered(exit.value) ? Effect.void : upgradeWake,
      ),
    );
    if (Option.isSome(waited) && delivered(waited)) return waited.value;
    return yield* restore(
      readTask(scope, taskId, {
        waitTimedOut: Option.isNone(waited),
        source: "delegate_task",
        replayOwnerRunId,
      }),
    );
  });

  /**
   * A task that runs in a linked environment, answered from its row here:
   * the follower records its result once its thread there ends.
   */
  const readRemoteTask = Effect.fn("OrchestratorMcpService.readRemoteTask")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    waitTimedOut: boolean,
    source: TaskRead | undefined,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const remoteRunStatus =
      task.result === null ? yield* remoteDelegation.runStatus(scope, task) : null;
    const observedAt = remoteRunStatus !== null ? yield* DateTime.now : null;
    const status: OrchestratorMcpDelegateTaskResult["status"] =
      task.result === null
        ? workingTaskStatus(remoteRunStatus ?? (task.status === "pending" ? "queued" : "running"))
        : task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
          ? task.status
          : "completed";
    const terminal = isTerminalTaskStatus(status);
    let observation: RemoteTaskObservation | undefined =
      threadManagement.readRemoteTaskObservation === undefined
        ? undefined
        : yield* threadManagement.readRemoteTaskObservation(scope.thread.threadId, task.id);
    let latestSummary: string | null = null;
    // Only an explicit task_status asks the peer; wakes and waits reuse the recorded observation.
    // A task awaiting admission there has no thread there to observe yet.
    const awaitingAdmission =
      task.remoteChild === undefined && task.status === "waiting" && task.result === null;
    let unableToRefresh = false;
    if (source === "task_status" && !awaitingAdmission) {
      const observed = yield* remoteDelegation.observe(scope, task).pipe(Effect.result);
      if (observed._tag === "Failure") {
        unableToRefresh = true;
      } else {
        observation = observed.success.observation;
        latestSummary = observed.success.latestTerminalSummary;
      }
    }
    if (
      source !== undefined &&
      terminal &&
      !unableToRefresh &&
      task.completionDelivery?.state !== "acknowledged" &&
      (task.completionDelivery?.state !== "disposed" || task.completionDelivery.sharedRemoteResult)
    ) {
      yield* acknowledgeTask(scope, task.id, source);
    }
    const waitReason = awaitingAdmission
      ? yield* remoteDelegation.unboundWaitReason(task)
      : observedWaitReason(observation);
    const unconfirmedStop =
      source === "task_status" && terminal && owesRemoteStop(task)
        ? yield* remoteDelegation.unconfirmedStop(task)
        : undefined;
    const hasPendingQuestion = observedQuestionCount(observation?.blockingQuestions) > 0;
    const { liveness, lastEvidenceAt } = deriveRemoteTaskLiveness({
      task,
      status,
      remoteRunStatus,
      awaitingAdmission,
      hasPendingQuestion,
      waitReason,
      observedAt,
    });
    const summary = task.result ?? (task.status === "waiting" ? (task.progress ?? null) : null);
    const latestTerminalSummary =
      latestSummary ??
      (terminal &&
      (observation?.childProgress === undefined ||
        observation.childProgress.latestTerminalRunId === task.remoteChild?.runId)
        ? task.result
        : null);
    // A parent that reads the result here may never get the completion message that says this too.
    const next = terminal
      ? openQuestionsText([task]).trimEnd()
      : task.completionDelivery?.state === "disposed"
        ? ""
        : ORCHESTRATOR_MCP_RUNNING_TASK_NEXT;
    return {
      taskId: task.id,
      childThreadId: null,
      ...(task.remoteChild === undefined
        ? {}
        : {
            remoteChild: task.remoteChild,
            link: formatThreadLink(task.remoteChild, task.remoteChild.title),
          }),
      childRunId: null,
      childNodeId: task.id,
      status,
      workState: terminal ? "result_available" : "working",
      liveness,
      lastEvidenceAt,
      hasPendingChildRuns: observation?.childProgress?.hasPendingChildRuns ?? false,
      ...(observation === undefined ? {} : { remoteObservation: observation }),
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      options: task.modelSelection?.options ?? [],
      executedModel: task.executedModel ?? null,
      // While admission there is pending, its progress says why.
      summary,
      resultContextTransferId: null,
      latestTerminalRunId: observation?.childProgress?.latestTerminalRunId ?? null,
      // Observed child progress is authoritative, including no terminal run yet.
      latestTerminalStatus:
        observation?.childProgress !== undefined
          ? observation.childProgress.latestTerminalStatus
          : terminal
            ? (status as OrchestratorMcpDelegateTaskResult["latestTerminalStatus"])
            : null,
      // As upstream does for local tasks, report only a different later answer.
      latestTerminalSummary: latestTerminalSummary === summary ? null : latestTerminalSummary,
      latestTerminalResultContextTransferId: null,
      // Its questions and approvals are answered in the environment it runs in.
      // Admission holds and observed remote questions keep their separate identities.
      hasPendingQuestion,
      ...(waitReason === undefined ? {} : { waitReason }),
      ...(unconfirmedStop === undefined ? {} : { unconfirmedStop }),
      pendingApproval: null,
      waitTimedOut,
      ...(next === "" ? {} : { next }),
    } satisfies OrchestratorMcpDelegateTaskResult;
  });

  const waitForTask = Effect.fn("OrchestratorMcpService.waitForTask")(
    function* (
      scope: McpThreadInvocationScope,
      taskId: NodeId,
      _timeoutMs: number,
      replayOwnerRunId?: RunId,
    ) {
      const streamError = (error: unknown) =>
        failure(
          "orchestration_error",
          `Unable to watch delegated task ${taskId}: ${errorMessage(error)}`,
        );
      // One global cursor before both reads captures later events from either thread.
      const afterSequence = yield* threadManagement
        .getThreadEventSequence(scope.thread.threadId)
        .pipe(Effect.mapError(streamError));
      const observe = readTask(scope, taskId, { source: "delegate_task", replayOwnerRunId });
      const initial = yield* observe;
      if (endsTaskWait(initial)) {
        return Option.some(initial);
      }
      // One stream per event type, so transcript events never fill a buffer.
      // A remote task has no child here; its completion lands on the parent.
      const childThreadId = initial.childThreadId;
      const wakeEvents =
        childThreadId === null
          ? TASK_WAKE_EVENTS.filter(({ thread }) => thread === "parent")
          : TASK_WAKE_EVENTS;
      return yield* Stream.mergeAll(
        wakeEvents.map(({ thread, eventType }) =>
          threadManagement
            .streamStoredEventsFrom({
              threadId:
                thread === "parent" || childThreadId === null
                  ? scope.thread.threadId
                  : childThreadId,
              afterSequence,
              eventType,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  thread === "child" ||
                  !isTaskWakeDomainEvent(event) ||
                  event.type !== "subagent.updated" ||
                  event.payload.id === taskId,
              ),
            ),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(streamError),
        Stream.mapEffect(() => observe),
        Stream.filter(endsTaskWait),
        Stream.runHead,
      );
    },
    (effect, _scope, _taskId, timeoutMs, _replayOwnerRunId?: RunId) =>
      effect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.map(Option.flatten)),
  );

  const refExists = (cwd: string, revision: string) =>
    gitDriver.resolveCommit({ cwd, revision }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const resolveScheduledTaskBaseRef = Effect.fn(
    "OrchestratorMcpService.resolveScheduledTaskBaseRef",
  )(function* (cwd: string) {
    const remoteName = yield* gitDriver
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    const conventional = ["main", "master"];
    if (remoteName !== null) {
      const remoteDefault = yield* gitDriver
        .resolveDefaultBranchName(cwd, remoteName)
        .pipe(Effect.orElseSucceed(() => null));
      // Fetch does not update a recorded HEAD, so it can outlive the branch it names.
      for (const branch of remoteDefault === null
        ? conventional
        : [remoteDefault, ...conventional]) {
        // Launch resolves a bare name through a local branch's upstream, or else assumes `origin`.
        if (yield* refExists(cwd, `refs/remotes/${remoteName}/${branch}`)) {
          return `${remoteName}/${branch}`;
        }
      }
    }
    // Local-only repositories, or a remote with neither a usable HEAD nor a conventional branch.
    for (const branch of conventional) {
      if (yield* refExists(cwd, `refs/heads/${branch}`)) return branch;
    }
    return "main";
  });

  const scheduledTaskWorkspaceStrategy = Effect.fn(
    "OrchestratorMcpService.scheduledTaskWorkspaceStrategy",
  )(function* (boundToThread: boolean, projectId: ProjectId) {
    if (boundToThread) return { type: "root" as const };
    const { workspaceRoot } = yield* requireProject(projectId);
    // Jones: each run chooses conversation-first or an eager worktree, as a composer launch does.
    return {
      type: "auto" as const,
      baseRef: yield* resolveScheduledTaskBaseRef(workspaceRoot),
    };
  });

  const scheduledTaskRunModes = Effect.fn("OrchestratorMcpService.scheduledTaskRunModes")(
    function* (task: ScheduledTask) {
      const modes = [{ runtimeMode: task.runtimeMode, interactionMode: task.interactionMode }];
      if (task.threadId === null) return modes;
      const bound = yield* threadManagement
        .getThreadShell(task.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      return bound === null || bound.deletedAt !== null ? modes : [...modes, bound];
    },
  );

  const withinLimits = (
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
    modes: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
  ) =>
    runtimeModeRank(modes.runtimeMode) <= runtimeModeRank(limits.runtimeMode) &&
    interactionModeRank(modes.interactionMode) <= interactionModeRank(limits.interactionMode);

  /**
   * Creation returns a webhook URL only to callers allowed to start its runs: never a read-only
   * client, and a thread caller only with a live turn at modes covering every mode the task runs at.
   */
  const summarizeScheduledTask = Effect.fn("OrchestratorMcpService.summarizeScheduledTask")(
    function* (
      scope: McpInvocationScope,
      caller: {
        readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "runs"> | undefined;
        readonly limits: {
          readonly runtimeMode: RuntimeMode;
          readonly interactionMode: ProviderInteractionMode;
        };
      },
      task: ScheduledTask,
    ) {
      const live =
        caller.parent === undefined
          ? scope.client?.access !== "read-only"
          : Exit.isSuccess(yield* Effect.exit(assertLiveCaller(scope, caller.parent)));
      const modes = yield* scheduledTaskRunModes(task).pipe(Effect.option);
      return scheduledTaskSummary(
        task,
        live &&
          Option.isSome(modes) &&
          modes.value.every((mode) => withinLimits(caller.limits, mode)),
        yield* Clock.currentTimeMillis,
      );
    },
  );

  const requireScheduledTaskWithinLimits = Effect.fn(
    "OrchestratorMcpService.requireScheduledTaskWithinLimits",
  )(function* (
    task: ScheduledTask,
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ) {
    for (const modes of yield* scheduledTaskRunModes(task)) {
      yield* resolveRuntimeMode(limits.runtimeMode, modes.runtimeMode);
      yield* resolveInteractionMode(limits.interactionMode, modes.interactionMode);
    }
  });

  /**
   * A scheduled task the caller may change: one whose runs execute at modes no
   * broader than the caller's own, so editing its prompt cannot run work above
   * the caller's limits.
   */
  const loadScheduledTask = Effect.fn("OrchestratorMcpService.loadScheduledTask")(function* (
    scheduledTaskId: ScheduledTask["id"],
    limits: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
  ): Effect.fn.Return<ScheduledTask, OrchestratorMcpFailure> {
    const { tasks } = yield* scheduledTasks
      .list()
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
        ),
      );
    const task = tasks.find((candidate) => candidate.id === scheduledTaskId);
    if (task === undefined) {
      return yield* failure("task_not_found", `Scheduled task ${scheduledTaskId} was not found.`);
    }
    yield* requireScheduledTaskWithinLimits(task, limits);
    return task;
  });

  return OrchestratorMcpService.of({
    scheduleTask: Effect.fn("OrchestratorMcpService.scheduleTask")(function* (scope, input) {
      const { parent, limits } = yield* loadCaller(scope, ["runs"]);
      const projectId = yield* resolveProjectTarget(scope, parent, input.projectId);
      yield* assertLiveCallerForOtherProject(scope, parent, projectId);
      const project = yield* requireProject(projectId);
      const bindToCurrentThread =
        input.bindToCurrentThread ??
        (parent !== undefined && parent.thread.projectId === projectId);
      if (bindToCurrentThread && (parent === undefined || parent.thread.projectId !== projectId)) {
        return yield* failure(
          "invalid_request",
          parent === undefined
            ? "bindToCurrentThread needs an agent running inside a T3 thread."
            : "bindToCurrentThread binds to this thread, which belongs to a different project.",
        );
      }
      let modelSelection = parent?.thread.modelSelection;
      if (modelSelection === undefined) {
        modelSelection = yield* projectDefaultModelSelection(project);
        if (isAgentCaller(scope)) {
          modelSelection = agentStartedSelection(
            modelSelection,
            yield* providerRegistry.getProviders,
            project.workspaceRoot,
          );
        }
      }
      const derivedTitle = promptTitle(input.prompt);
      const title =
        firstLineTitle(input.title) ?? (derivedTitle.length > 0 ? derivedTitle : "Scheduled task");
      // Scope the idempotency key by provider session so two callers
      // reusing the same clientRequestId cannot collide on one task row.
      const commandId =
        input.clientRequestId === undefined
          ? undefined
          : stableCommandId({
              scope,
              requestKey: input.clientRequestId,
              operation: "schedule-task",
            });
      const createdFrom = callerThread(scope);
      const upsertInput: ScheduledTaskUpsertInput = {
        title,
        prompt: input.prompt,
        enabled: input.enabled ?? true,
        schedule: input.schedule,
        projectId,
        threadId: bindToCurrentThread && parent !== undefined ? parent.thread.id : null,
        threadMode: input.freshSession
          ? "fresh_session"
          : bindToCurrentThread
            ? "continue"
            : "new_thread",
        workspaceStrategy: yield* scheduledTaskWorkspaceStrategy(bindToCurrentThread, projectId),
        modelSelection,
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
        ...(input.gateScript === undefined ? {} : { gateScript: input.gateScript }),
        createdBy: "agent",
        creationSource: "mcp",
        ...(createdFrom === undefined ? {} : { createdFrom }),
        ...(commandId === undefined ? {} : { commandId }),
      };
      // A replayed key rewrites the task it created, which its user may since have raised or
      // rebound: that is an edit of the task as it now stands.
      let replayed: ScheduledTask | undefined;
      if (commandId !== undefined) {
        const replayedId = ScheduledTaskService.scheduledTaskIdForCommand(commandId);
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not load scheduled task: ${error.message}`),
            ),
          );
        replayed = tasks.find((candidate) => candidate.id === replayedId);
        if (replayed !== undefined) yield* requireScheduledTaskWithinLimits(replayed, limits);
      }
      yield* requireGateScriptAllowed({
        gateScript: input.gateScript,
        schedule: input.schedule,
        existing: replayed,
        limits,
        runtimeModeCeiling: scope.runtimeModeCeiling,
      });
      const { task } = yield* scheduledTasks
        .upsert(upsertInput)
        .pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Could not schedule task: ${error.message}`),
          ),
        );
      return yield* summarizeScheduledTask(scope, { parent, limits }, task);
    }),
    listScheduledTasks: Effect.fn("OrchestratorMcpService.listScheduledTasks")(
      function* (scope, input) {
        const { parent } = yield* loadCaller(scope, []);
        const projectId = input.projectId ?? parent?.thread.projectId;
        const { tasks } = yield* scheduledTasks
          .list()
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not list scheduled tasks: ${error.message}`),
            ),
          );
        const nowMs = yield* Clock.currentTimeMillis;
        return {
          tasks: tasks
            .filter(
              (task) =>
                (projectId === undefined || task.projectId === projectId) &&
                (input.scheduledTaskId === undefined || task.id === input.scheduledTaskId),
            )
            .map((task) => {
              const summary = scheduledTaskSummary(task, false, nowMs);
              if (input.scheduledTaskId !== undefined) return summary;
              const { prompt: _prompt, ...row } = summary;
              return row;
            }),
        };
      },
    ),
    updateScheduledTask: Effect.fn("OrchestratorMcpService.updateScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        yield* requireGateScriptAllowed({
          gateScript: input.gateScript,
          schedule: input.schedule,
          existing,
          limits,
          runtimeModeCeiling: scope.runtimeModeCeiling,
        });
        if (input.modelSelection !== undefined) {
          if (
            input.prompt !== undefined ||
            input.title !== undefined ||
            input.schedule !== undefined ||
            input.enabled !== undefined ||
            input.bindToCurrentThread !== undefined ||
            input.freshSession !== undefined ||
            input.gateScript !== undefined
          ) {
            return yield* failure("invalid_request", "Send modelSelection as a standalone edit.");
          }
          if (existing.threadId !== null || scheduledTaskThreadMode(existing) !== "new_thread") {
            return yield* failure(
              "invalid_request",
              "Use the target thread's model settings for tasks that reuse a thread.",
            );
          }
          const { instanceId, model } = input.modelSelection;
          const provider = (yield* loadProviders).find(
            (candidate) => candidate.instanceId === instanceId,
          );
          if (
            provider === undefined ||
            !provider.enabled ||
            !(yield* threadManagement.isProviderInstanceEnabledForProject({
              projectId: existing.projectId,
              instanceId,
            }))
          ) {
            return yield* failure(
              "provider_unavailable",
              `Provider instance ${instanceId} is unavailable for this project.`,
            );
          }
          yield* requireAdvertisedModel(provider, model);
          const descriptors = advertisedModel(provider, model)?.capabilities?.optionDescriptors;
          const options = withBooleanOptionValues(descriptors, input.modelSelection.options);
          const invalid = invalidOptionSelections(options ?? [], descriptors ?? []);
          if (invalid.length > 0) {
            return yield* failure(
              "invalid_request",
              `Model ${model} on provider ${instanceId} rejected options: ${invalid.join(" ")}`,
            );
          }
          const selection: ModelSelection = {
            instanceId,
            model,
            ...(options === undefined ? {} : { options }),
          };
          const task = yield* scheduledTasks
            .setModelSelection(existing, selection)
            .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
          return scheduledTaskSummary(task, false, yield* Clock.currentTimeMillis);
        }
        if (
          input.bindToCurrentThread === true &&
          (parent === undefined || parent.thread.projectId !== existing.projectId)
        ) {
          return yield* failure(
            "invalid_request",
            parent === undefined
              ? "bindToCurrentThread needs an agent running inside a T3 thread."
              : "bindToCurrentThread binds to this thread, which belongs to a different project.",
          );
        }
        // A save keeps a bound thread unless the task goes back to new threads, so this pair
        // would leave runs in the old thread.
        if (
          input.bindToCurrentThread === false &&
          input.freshSession === true &&
          existing.threadId !== null
        ) {
          return yield* failure(
            "invalid_request",
            "To move this task to a new thread with fresh sessions, first unbind it with bindToCurrentThread: false, then set freshSession: true in a second call.",
          );
        }
        const threadId =
          input.bindToCurrentThread === undefined
            ? existing.threadId
            : input.bindToCurrentThread && parent !== undefined
              ? parent.thread.id
              : null;
        // Reset the workspace only when the binding flips, so unbinding cannot leave runs in the shared checkout.
        const workspaceStrategy =
          (threadId === null) === (existing.threadId === null)
            ? existing.workspaceStrategy
            : yield* scheduledTaskWorkspaceStrategy(threadId !== null, existing.projectId);
        const upsertInput: ScheduledTaskUpsertInput = {
          id: existing.id,
          requireExisting: true,
          title: firstLineTitle(input.title) ?? existing.title,
          prompt: input.prompt ?? existing.prompt,
          enabled: input.enabled ?? existing.enabled,
          schedule: input.schedule ?? existing.schedule,
          projectId: existing.projectId,
          threadId,
          threadMode:
            input.freshSession === undefined && input.bindToCurrentThread === undefined
              ? scheduledTaskThreadMode(existing)
              : (input.freshSession ??
                  (input.bindToCurrentThread !== false &&
                    scheduledTaskThreadMode(existing) === "fresh_session"))
                ? "fresh_session"
                : threadId === null &&
                    (input.bindToCurrentThread === false ||
                      scheduledTaskThreadMode(existing) === "new_thread")
                  ? "new_thread"
                  : "continue",
          workspaceStrategy,
          // Omitted keeps the stored mode, which may be one only Settings offers.
          ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
          ...(input.gateScript === undefined ? {} : { gateScript: input.gateScript }),
          modelSelection: existing.modelSelection,
          modelSelectionChanged: false,
          runtimeMode: existing.runtimeMode,
          interactionMode: existing.interactionMode,
          createdBy: existing.createdBy,
          creationSource: existing.creationSource,
        };
        const { task } = yield* scheduledTasks
          .upsert(upsertInput)
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not update scheduled task: ${error.message}`),
            ),
          );
        return scheduledTaskSummary(task, false, yield* Clock.currentTimeMillis);
      },
    ),
    deleteScheduledTask: Effect.fn("OrchestratorMcpService.deleteScheduledTask")(
      function* (scope, input) {
        const { parent, limits } = yield* loadCaller(scope, ["runs"]);
        const existing = yield* loadScheduledTask(input.scheduledTaskId, limits);
        yield* assertLiveCallerForOtherProject(scope, parent, existing.projectId);
        yield* scheduledTasks
          .delete({ id: existing.id })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not delete scheduled task: ${error.message}`),
            ),
          );
        return { scheduledTaskId: existing.id, deleted: true };
      },
    ),
    requestSecret: Effect.fn("OrchestratorMcpService.requestSecret")(function* (scope, input) {
      const { scope: threadScope, parent } = yield* loadThreadCaller(scope, "request_secret");
      const threadId = threadScope.thread.threadId;
      const run = ThreadManagementService.latestActiveRun(parent);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== threadScope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "Asking for a secret requires an active run owned by this MCP provider session.",
        );
      }
      if (
        input.fields !== undefined &&
        (input.value !== undefined || input.delivery === "secretRef")
      ) {
        return yield* failure(
          "invalid_request",
          '`fields` values are saved as files. Leave out `value` and `delivery: "secretRef"`.',
        );
      }
      const delivery = input.fields === undefined ? input.delivery : "file";
      // A secret the user already pasted needs no card: it goes straight to a file.
      if (input.value !== undefined) {
        if (input.delivery === "secretRef") {
          return yield* failure(
            "invalid_request",
            'A pasted `value` is saved as a file. Leave out `delivery: "secretRef"`.',
          );
        }
        const file = yield* secretRequests
          .savePasted({
            threadId,
            requestNamespace: scope.requestNamespace,
            requestKey: yield* requestKey(input.clientRequestId),
            value: input.value,
          })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        yield* Effect.annotateCurrentSpan({ "secret_request.status": "saved_pasted" });
        yield* Metrics.increment(Metrics.secretRequestsTotal, { status: "saved_pasted" });
        return { status: "saved" as const, file, note: SECRET_FILE_NOTE };
      }
      const runId = run.id;
      const nodeId = run.rootNodeId;
      const key = `${runId}:${yield* requestKey(input.clientRequestId)}`;
      const turnItemId = TurnItemId.make(
        `turn-item:secret-request:${stablePart(threadId)}:${stablePart(key)}`,
      );
      const record = (secretStatus: "pending" | "cancelled") =>
        threadManagement
          .dispatch({
            type: "secret_request.record",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: `secret-${secretStatus}`,
            }),
            threadId: threadId,
            runId,
            nodeId,
            turnItemId,
            label: input.label,
            reason: input.reason,
            ...(input.url === undefined ? {} : { url: input.url }),
            ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
            ...(delivery === "file" ? { delivery: "file" as const } : {}),
            ...(input.fields === undefined ? {} : { fields: input.fields }),
            secretStatus,
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Could not record the secret request: ${errorMessage(error)}`,
              ),
            ),
          );
      // Only this call can hand the agent its ref, so the card must not
      // outlive it: a timeout, a failed wait or an aborted call closes it as
      // cancelled.
      const closeCard = record("cancelled").pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not close a secret request card", { error: error.message }),
        ),
      );

      const answered = yield* Effect.acquireUseRelease(
        record("pending"),
        () =>
          Effect.gen(function* () {
            while (true) {
              const projection = yield* threadManagement
                .getThreadRecords(threadId, ["runs", "turnItems"], {
                  runIds: [runId],
                  turnItemTypes: ["secret_request"],
                  messageRoles: [],
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to read the secret request: ${errorMessage(error)}`,
                    ),
                  ),
                );
              const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
              const current = projection.runs.find((candidate) => candidate.id === runId);
              if (item?.type === "secret_request" && item.secretStatus !== "pending") {
                if (item.secretStatus !== "cancelled") {
                  return { kind: "answered" as const, status: item.secretStatus };
                }
                return current !== undefined &&
                  !ThreadManagementService.isTerminalRunStatus(current.status) &&
                  current.rootNodeId === nodeId
                  ? { kind: "cancelled_in_run" as const }
                  : { kind: "cancelled" as const };
              }
              if (
                current === undefined ||
                ThreadManagementService.isTerminalRunStatus(current.status)
              ) {
                yield* record("cancelled");
                return { kind: "cancelled" as const };
              }
              // A steering restart replaced the run's root, so this request belonged to
              // the superseded attempt: its card can never be answered into that attempt,
              // and the call must stop blocking the agent's turn.
              if (current.rootNodeId !== nodeId) {
                yield* record("cancelled");
                return { kind: "cancelled" as const };
              }
              yield* Effect.sleep(Duration.millis(SECRET_REQUEST_POLL_INTERVAL_MS));
            }
          }).pipe(
            Effect.timeoutOption(
              Duration.millis(
                Math.min(
                  input.timeoutMs ?? DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
                  MAX_SECRET_REQUEST_TIMEOUT_MS,
                ),
              ),
            ),
          ),
        (_, exit) => (Exit.isSuccess(exit) && Option.isSome(exit.value) ? Effect.void : closeCard),
      );
      if (Option.isSome(answered) && answered.value.kind === "cancelled_in_run") {
        // Let fast steers reach the provider before returning cancelled; bounded so adapters
        // whose steer waits on tool return (ACP, Cursor) never stall.
        yield* threadManagement
          .awaitActiveSteerDelivery(threadId)
          .pipe(Effect.timeoutOption(Duration.millis(SECRET_REQUEST_STEER_DELIVERY_WAIT_MS)));
      }
      const status = Option.isSome(answered)
        ? answered.value.kind === "answered"
          ? answered.value.status
          : ("cancelled" as const)
        : yield* threadManagement
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.map((records) => {
                const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
                return item?.type === "secret_request" &&
                  (item.secretStatus === "saved" || item.secretStatus === "declined")
                  ? item.secretStatus
                  : ("timed_out" as const);
              }),
              Effect.orElseSucceed(() => "timed_out" as const),
            );
      yield* Effect.annotateCurrentSpan({ "secret_request.status": status });
      yield* Metrics.increment(Metrics.secretRequestsTotal, { status });
      if (status !== "saved") return { status, note: SECRET_REQUEST_UNSAVED_NOTE[status] };
      if (delivery === "file") {
        const saved = yield* secretRequests
          .saveToFile({ threadId, turnItemId })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        return { status, ...saved, note: SECRET_FILE_NOTE };
      }
      const secretRef = yield* secretRequests.savedRef({ threadId: threadId, turnItemId });
      if (Option.isNone(secretRef)) {
        return yield* failure(
          "orchestration_error",
          "The user saved the secret, but it could not be read. Ask again with a new clientRequestId.",
        );
      }
      return { status, secretRef: secretRef.value };
    }),

    capabilities: Effect.fn("OrchestratorMcpService.capabilities")(function* (scope, input = {}) {
      const { parent, limits } = yield* loadCaller(scope, []);
      const cwd = parent === undefined ? undefined : yield* parentWorkspaceCwd(parent);
      const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failure("orchestration_error", "Unable to read server settings.")),
      );
      const enabledForCaller = (provider: ServerProvider) =>
        parent === undefined ||
        resolveProjectProviderInstanceEnabled(
          settings,
          parent.thread.projectId,
          provider.instanceId,
        );
      const providerInstances = yield* Effect.serviceOption(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
      );
      if (input.refresh === true) {
        yield* providerRegistry.invalidateModelCaches({ cwd, fresh: true });
        yield* providerRegistry.refresh();
        if (Option.isSome(providerInstances)) {
          const refreshedProviders = yield* loadProviders;
          const instances = yield* providerInstances.value.listInstances;
          yield* Effect.forEach(
            instances.filter(
              (instance) =>
                instance.refreshModels !== undefined &&
                refreshedProviders.some(
                  (provider) =>
                    provider.instanceId === instance.instanceId &&
                    provider.enabled &&
                    provider.installed,
                ),
            ),
            (instance) =>
              (instance.refreshModels?.() ?? Effect.void).pipe(
                Effect.ignore({ log: true }),
                Effect.andThen(providerRegistry.refreshInstance(instance.instanceId)),
              ),
            { concurrency: "unbounded", discard: true },
          );
        }
      }
      const cachedProviders = yield* loadProviders;
      // Periodic health checks need a client lease, so a headless or peer-driven host re-probes here.
      const unhealthy =
        input.refresh === true
          ? []
          : cachedProviders.filter(
              (provider) =>
                provider.enabled &&
                provider.installed &&
                (provider.status === "error" || provider.auth.status === "unauthenticated") &&
                enabledForCaller(provider) &&
                orchestrationCapableInstanceIds.has(provider.instanceId),
            );
      yield* Effect.forEach(
        unhealthy,
        (provider) => providerRegistry.refreshInstance(provider.instanceId),
        { concurrency: "unbounded", discard: true },
      );
      const machineProviders = unhealthy.length > 0 ? yield* loadProviders : cachedProviders;
      const toScan =
        cwd === undefined
          ? []
          : machineProviders.filter(
              (provider) =>
                provider.enabled &&
                (input.refresh === true ||
                  !provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd)),
            );
      if (cwd !== undefined && toScan.length > 0) {
        if (input.refresh === true) {
          // `fresh: true` drops sibling snapshots for `cwd`; run it once first so concurrent scans don't drop each other.
          const [first, ...rest] = toScan;
          if (first !== undefined) {
            yield* scanWorkspace(first.instanceId, cwd, { fresh: true });
          }
          if (rest.length > 0) {
            yield* Effect.forEach(rest, (provider) => scanWorkspace(provider.instanceId, cwd), {
              concurrency: "unbounded",
              discard: true,
            });
          }
        } else {
          yield* Effect.forEach(
            toScan,
            (provider) => scanWorkspace(provider.instanceId, cwd, { modelsOnly: true }),
            {
              concurrency: "unbounded",
              discard: true,
            },
          );
        }
      }
      const providers = withWorkspaceModels(
        toScan.length > 0 ? yield* loadProviders : machineProviders,
        cwd,
      );
      const inherited = parent?.thread.modelSelection;
      const callerSettings = resolveProjectSettings(
        settings,
        parent?.thread.projectId ?? null,
      ).settings;
      const searchTerms = foldSearchText(input.search ?? "")
        .split(/\s+/)
        .filter(Boolean);
      const hostStartAdmission = yield* hostAdmission.snapshot;
      const accountRoutingEpochs = yield* (
        accountRoutingControl?.epochs.pipe(Effect.orElseSucceed(() => undefined)) ??
        Effect.undefined
      );
      return {
        parentThreadId: parent?.thread.id ?? null,
        inheritedProviderInstanceId: inherited?.instanceId ?? null,
        inheritedModel: inherited?.model ?? null,
        inheritedOptions:
          knownOptions(
            inherited?.options,
            providers
              .find((provider) => provider.instanceId === inherited?.instanceId)
              ?.models.find((model) => model.slug === inherited?.model)?.capabilities
              ?.optionDescriptors,
          ) ?? [],
        runtimeMode: limits.runtimeMode,
        interactionMode: limits.interactionMode,
        ...(hostStartAdmission === undefined ? {} : { hostStartAdmission }),
        providers: providers.flatMap((provider) => {
          // Snapshots list instances any project enables; delegate_task checks the caller's project.
          const constraints = providerConstraints(
            enabledForCaller(provider) ? provider : { ...provider, enabled: false },
            orchestrationCapableInstanceIds.has(provider.instanceId),
          );
          const canRunChildTask = constraints.length === 0;
          const isFavorite = (model: ServerProviderModel) =>
            (settings.favorites ?? []).some(
              (favorite) =>
                favorite.provider === provider.instanceId &&
                resolveModelFavoriteSlug([provider], favorite) === model.slug,
            );
          const preferences = settings.providerModelPreferences;
          // Jones: omit models/runtimeModes for constrained providers and drop non-matching empty providers on search.
          const { listed, omitted } = canRunChildTask
            ? listCapabilityModels({
                provider,
                preferences:
                  preferences != null && Object.hasOwn(preferences, provider.instanceId)
                    ? preferences[provider.instanceId]
                    : undefined,
                searchTerms,
                isPinned: (model) =>
                  model.isCustom ||
                  (inherited?.instanceId === provider.instanceId &&
                    inherited.model === model.slug) ||
                  isFavorite(model),
              })
            : { listed: [], omitted: 0 };
          if (searchTerms.length > 0 && listed.length === 0) {
            const { providerText, providerWords } = providerSearchTextAndWords(provider);
            const matchesProvider =
              searchTerms.every((term) => providerText.includes(term)) ||
              (!canRunChildTask && searchTerms.some((term) => providerWords.has(term)));
            if (!matchesProvider) {
              return [];
            }
          }
          return [
            {
              providerInstanceId: provider.instanceId,
              driverKind: provider.driver,
              displayName: provider.displayName ?? null,
              models: listed.map((model) => {
                const options = model.capabilities?.optionDescriptors ?? [];
                // The tier a child gets when its target names none, as resolveTarget picks it.
                const childOptions =
                  inherited !== undefined && selectsModel(inherited, provider, model.slug)
                    ? inherited.options
                    : isAgentCaller(scope)
                      ? withoutUnrequestedFastTier(
                          savedModelOptions(callerSettings, provider, model.slug),
                          options,
                        )
                      : undefined;
                const serviceTier = childOptions?.find(
                  ({ id }) => id === STANDARD_SERVICE_TIER.id,
                )?.value;
                return {
                  id: model.slug,
                  ...(model.name.toLowerCase() === model.slug.toLowerCase()
                    ? {}
                    : { label: model.name }),
                  ...(options.length === 0
                    ? {}
                    : {
                        options: options.map((option) =>
                          capabilityModelOption(option, serviceTier),
                        ),
                      }),
                  ...(isFavorite(model) ? { favorite: true as const } : {}),
                };
              }),
              ...(omitted === 0 ? {} : { omittedModels: omitted }),
              ...(!canRunChildTask ||
              provider.supportedRuntimeModes === undefined ||
              provider.supportedRuntimeModes.length === 0
                ? {}
                : { runtimeModes: [...provider.supportedRuntimeModes] }),
              canRunChildTask,
              canRunCrossProviderChildTask: canRunChildTask,
              constraints: [...constraints],
            },
          ];
        }),
        ...(accountRoutingEpochs === undefined ? {} : { accountRoutingEpochs }),
        features: {
          ...(Option.isSome(dispatcher) ? { dispatcherSlotVersion: DISPATCHER_SLOT_VERSION } : {}),
          ...(attachmentForwarding === undefined
            ? {}
            : { threadAttachmentForwardingVersion: THREAD_ATTACHMENT_FORWARDING_VERSION }),
          ...(yield* remoteAdmissionFeatures),
          appOwnedSubagents: true,
          ...(autoAccountRouter.available && scope.client?.linked !== true
            ? { accountAutoRouting: true as const, accountRoutingFamilyLaunch: true as const }
            : {}),
          asyncPolling: true,
          cancellation: true,
          batchThreadCreation: true,
          threadManagement: true,
          incrementalThreadRead: true,
          threadContentEvidence: THREAD_CONTENT_EVIDENCE_CAPABILITY,
          workspaceInspectionVersion: WORKSPACE_INSPECTION_VERSION,
          workspaceFetchVersion: WORKSPACE_FETCH_VERSION,
          worktreePublishVersion: WORKTREE_PUBLISH_VERSION,
          threadHistoryMirrorVersion: THREAD_HISTORY_MIRROR_VERSION,
          structuredWorkflowOutput: true,
          remoteTaskObservationVersion: ObservationSupport.version,
          remoteTaskNamedSettlementVersion: REMOTE_TASK_NAMED_SETTLEMENT_VERSION,
          remoteTaskSendSettlementVersion: REMOTE_TASK_SEND_SETTLEMENT_VERSION,
          delegatedTaskStopVersion: DELEGATED_TASK_STOP_VERSION,
          delegatedLaunchCancellationVersion: DELEGATED_LAUNCH_CANCELLATION_VERSION,
          delegatedLaunchLookupVersion: DELEGATED_LAUNCH_LOOKUP_VERSION,
          ...(yield* sendIngress.capabilities(scope)),
          ...(resultDependencies === undefined ||
          !(yield* resultDependencies.available.pipe(Effect.mapError(unavailable)))
            ? {}
            : { threadResultRequestVersion: "t3.thread-result-request/v1" as const }),
          slotPools: true,
          scheduledTasks: true,
          scheduledTaskGateScripts: true,
          maxBatchThreads: 20,
        },
      };
    }),
    delegateTask: Effect.fn("OrchestratorMcpService.delegateTask")(function* (
      callerScope,
      input,
      beforeWrite = Effect.void,
    ) {
      const title = firstLineTitle(input.title);
      const environmentId =
        input.target === undefined
          ? undefined
          : PeerForwarding.remoteTarget(callerScope, input.target.environmentId);
      if (input.target !== undefined && environmentId !== undefined) {
        yield* requireCapability(callerScope);
        const scope = yield* requireThreadScope(callerScope, "delegate_task");
        yield* beforeWrite;
        yield* DelegatedTaskWorkspace.assertUnattachedDelegation({
          parentThreadId: scope.thread.threadId,
          strategy: input.workspaceStrategy,
          git: gitDriver,
        });
        if (input.accountRouting !== undefined) return yield* localAccountRoutingRequired();
        // The task's child runs as an ordinary thread there; this thread keeps the task.
        const delegationLookup = yield* remoteDelegation.delegate(scope, {
          ...input,
          ...(title === undefined ? {} : { title }),
          target: { ...input.target, environmentId },
        });
        const { taskId } = delegationLookup;
        return yield* (
          input.mode === "wait"
            ? awaitTask(scope, taskId, taskId, input.timeoutMs)
            : readTask(scope, taskId, { source: "delegate_task" })
        ).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                ...error,
                code: error.code,
                message: error.message,
                delegationLookup,
              }),
          ),
        );
      }
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope, "delegate_task");
      const key = yield* requestKey(input.clientRequestId);
      // Jones: one key namespace per thread, with a read-only fallback to older task ids.
      const commandId = yield* resolveDelegateCommandId(threadManagement, {
        primary: stableCommandId({
          scope: callerKeyScope(scope),
          requestKey: key,
          operation: "delegate-task",
        }),
        parentThreadId: scope.thread.threadId,
        clientRequestId: scope.registryIssued ? input.clientRequestId : undefined,
      });
      const readAcceptedTask = Effect.gen(function* () {
        const replay = yield* recordedDelegation(threadManagement, commandId, scope.thread, (id) =>
          loadTargetThread(scope, id),
        );
        if (replay === undefined) return undefined;
        return {
          taskId: replay.task.id,
          replayOwnerRunId: replay.owner.id,
          readOnly: !ThreadManagementService.isActiveRun(replay.owner),
        };
      });
      const prepareDispatch = Effect.fn("OrchestratorMcpService.prepareDelegateDispatch")(
        function* () {
          const replay = yield* readAcceptedTask;
          if (replay !== undefined) {
            if (replay.readOnly) return { replay };
            // Access checks can span a turn change. Only the original run may rejoin a wait.
            const access = yield* beforeWrite.pipe(Effect.result);
            const live = yield* canObserveReplay(
              threadManagement,
              scope.thread.threadId,
              replay.replayOwnerRunId,
            );
            if (live && access._tag === "Failure") return yield* access.failure;
            return { replay: { ...replay, readOnly: !live } };
          }
          yield* beforeWrite;
          const parent = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
          if (
            input.target?.projectId !== undefined &&
            input.target.projectId !== parent.thread.projectId
          ) {
            return yield* failure(
              "invalid_request",
              "A local task runs in this thread's project. Omit target.projectId, or pass target.environmentId to run it in that environment's project.",
            );
          }
          const parentRun =
            ThreadManagementService.latestActiveRun(parent) ??
            (yield* backgroundSubagentRun(scope, parent.thread.id));
          if (
            parent.thread.deletedAt != null ||
            parent.thread.archivedAt != null ||
            parentRun === undefined ||
            parentRun.rootNodeId === null ||
            parentRun.providerInstanceId !== scope.thread.providerInstanceId
          ) {
            return yield* failure(
              "parent_not_active",
              "Delegated tasks require an active run owned by this MCP provider session.",
            );
          }
          const parentNodeId = parentRun.rootNodeId;
          yield* refuseUnsolicitedSupervision(parent.thread, input);
          const providers = yield* loadProviders;
          const requested = input.target;
          const familyOnly = familyOnlyDelegation(requested);
          const pinnedProvider =
            requested?.providerInstanceId === undefined
              ? undefined
              : providers.find(({ instanceId }) => instanceId === requested.providerInstanceId);
          const requestedModel =
            requested?.model ??
            (input.accountRouting !== undefined || pinnedProvider === undefined
              ? undefined
              : pinnedProvider.instanceId === parent.thread.modelSelection.instanceId
                ? parent.thread.modelSelection.model
                : pinnedProvider.models[0]?.slug);
          const requestedSelection =
            requestedModel === undefined || requested === undefined
              ? undefined
              : requested.providerInstanceId !== undefined
                ? {
                    instanceId: requested.providerInstanceId,
                    model: requestedModel,
                    ...(requested.options === undefined ? {} : { options: requested.options }),
                  }
                : familyOnly && supportedAgentRoutingFamily(requested.driverKind)
                  ? {
                      family: requested.driverKind,
                      model: requestedModel,
                      ...(requested.options === undefined ? {} : { options: requested.options }),
                    }
                  : undefined;
          if (input.accountRouting !== undefined && requestedSelection === undefined)
            return yield* failure(
              "invalid_request",
              "Auto account routing requires a target family or provider and a model.",
            );
          const routing = yield* launchRoutingIntent(
            requestedSelection,
            input.accountRouting !== undefined,
            true,
          );
          const childProject = yield* DelegatedTaskWorkspace.resolveDelegatedTaskProject({
            request: input,
            parentProjectId: parent.thread.projectId,
            loadProject: requireProject,
          });
          const autoProject =
            routing === undefined ? undefined : yield* requireProject(childProject.projectId);
          yield* DelegatedTaskWorkspace.assertUnattachedDelegation({
            parentThreadId: scope.thread.threadId,
            strategy: input.workspaceStrategy,
            project: requireProject(childProject.projectId),
            git: gitDriver,
          });
          let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined =
            yield* DelegatedTaskWorkspace.resolveExplicitDelegatedTaskWorkspace({
              request: input,
              project:
                autoProject === undefined
                  ? requireProject(childProject.projectId)
                  : Effect.succeed(autoProject),
              git: gitDriver,
              launches: threadLaunch,
            });
          const expectedWorkspace =
            autoProject === undefined
              ? undefined
              : {
                  projectRoot: autoProject.workspaceRoot,
                  worktreePath:
                    workspaceStrategy?.type === "existing_worktree"
                      ? workspaceStrategy.worktreePath
                      : workspaceStrategy?.type === "worktree" || input.isolation === "worktree"
                        ? null
                        : parent.thread.worktreePath,
                };
          const cwd =
            expectedWorkspace !== undefined
              ? (expectedWorkspace.worktreePath ?? expectedWorkspace.projectRoot)
              : workspaceStrategy?.type === "existing_worktree"
                ? workspaceStrategy.worktreePath
                : workspaceStrategy?.type === "worktree"
                  ? (yield* requireProject(childProject.projectId)).workspaceRoot
                  : yield* parentWorkspaceCwd(parent);
          if (input.isolation === "worktree") {
            const project = yield* requireProject(parent.thread.projectId);
            const conversations = yield* Effect.serviceOption(
              ConversationPolicy.ConversationPolicy,
            );
            const conversation = Option.isSome(conversations)
              ? yield* conversations.value
                  .lookup(parent.thread.id)
                  .pipe(
                    Effect.mapError(() =>
                      failure("invalid_request", "Unable to read the parent conversation binding."),
                    ),
                  )
              : null;
            const recorded =
              conversation !== null &&
              conversation.state !== "attached" &&
              Option.isSome(conversations)
                ? yield* conversations.value
                    .snapshot(parent.thread.id)
                    .pipe(
                      Effect.mapError(() =>
                        failure("invalid_request", "Unable to read the parent source commit."),
                      ),
                    )
                : null;
            const childRepositories = Effect.fn("OrchestratorMcpService.childRepositories")(
              function* () {
                const repositories = yield* threadLaunch
                  .childWorktreeRepositories({
                    projectId: parent.thread.projectId,
                    parentWorktreePath: parent.thread.worktreePath,
                  })
                  .pipe(
                    Effect.mapError((error) =>
                      failure(
                        "invalid_request",
                        `${error.detail} Use isolation "shared" to work in the parent's folder.`,
                      ),
                    ),
                  );
                if (repositories === undefined) return {};
                // At the project root these are every repository, picked because the agent cannot
                // name them; a parent's task folder holds ones someone chose.
                return parent.thread.worktreePath === null
                  ? { repositories, discoveredOptional: true }
                  : { repositories };
              },
            );
            if (recorded === null && (yield* threadLaunch.isNonGitProject(project.id))) {
              // A plain project folder has no commit of its own: each repository starts from the
              // parent's branch where it has it, and `HEAD` leaves it on its default branch.
              workspaceStrategy = {
                type: "worktree",
                baseRef: parent.thread.branch ?? "HEAD",
                ...(yield* childRepositories()),
              };
            } else {
              const base =
                recorded === null
                  ? yield* gitDriver
                      .resolveCommit({
                        cwd: parent.thread.worktreePath ?? project.workspaceRoot,
                        revision: "HEAD",
                      })
                      .pipe(
                        Effect.mapError(() =>
                          failure(
                            "invalid_request",
                            "Unable to resolve the parent checkout commit.",
                          ),
                        ),
                      )
                  : { commitSha: recorded.commit };
              // Worktree preparation resolves the base from the project root.
              if (parent.thread.worktreePath !== null) {
                yield* gitDriver
                  .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
                  .pipe(
                    Effect.mapError(() =>
                      failure(
                        "invalid_request",
                        `Isolation "worktree" creates the child checkout in project "${project.title}" (${project.workspaceRoot}), which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
                      ),
                    ),
                  );
              }
              // Other repositories can match the parent's branch while it points at
              // the checked-out commit. A recorded snapshot keeps its exact commit.
              const branch = parent.thread.branch;
              const branchAtBase =
                recorded === null &&
                branch !== null &&
                (yield* gitDriver
                  .resolveCommit({ cwd: project.workspaceRoot, revision: `refs/heads/${branch}` })
                  .pipe(
                    Effect.map((resolved) => resolved.commitSha === base.commitSha),
                    Effect.orElseSucceed(() => false),
                  ));
              workspaceStrategy = {
                type: "worktree",
                baseRef: branchAtBase ? branch : base.commitSha,
                startFromOrigin: false,
                // Past its cap the launch's default selection takes no nested repository. A parent
                // in a worktree keeps the launch default: its saved selection may name untracked
                // folders.
                ...(parent.thread.worktreePath === null ? yield* childRepositories() : {}),
              };
            }
          }
          const interactionMode = yield* resolveInteractionMode(
            parent.thread.interactionMode,
            input.interactionMode,
          );
          const targetInput = {
            parent,
            target: input.target,
            providers,
            projectId: childProject.projectId,
            cwd,
          };
          let autoRuntimeMode;
          if (routing !== undefined) {
            autoRuntimeMode = yield* resolveRuntimeMode(
              parent.thread.runtimeMode,
              input.runtimeMode,
            );
            yield* checkAutoAccountRuntimeCeiling(autoRuntimeMode, scope.runtimeModeCeiling);
            if (workspaceStrategy === undefined) {
              const conversations = yield* Effect.serviceOption(
                ConversationPolicy.ConversationPolicy,
              );
              const binding = Option.isSome(conversations)
                ? yield* conversations.value
                    .lookup(parent.thread.id)
                    .pipe(Effect.mapError(() => existingAccountRoutingWorkspaceRequired()))
                : null;
              if (binding !== null && binding.state !== "attached")
                return yield* existingAccountRoutingWorkspaceRequired();
            }
          }
          const autoTarget =
            routing === undefined ||
            autoRuntimeMode === undefined ||
            expectedWorkspace === undefined
              ? undefined
              : yield* resolveAutoDelegatedTarget(
                  targetInput,
                  autoRuntimeMode,
                  interactionMode,
                  routing,
                  expectedWorkspace,
                );
          const target = autoTarget ?? (yield* resolveTargetRechecking(targetInput));
          const runtimeMode = yield* resolveRuntimeMode(
            parent.thread.runtimeMode,
            autoRuntimeMode ?? input.runtimeMode,
            target,
          );
          // ThreadManagementService.dispatch is the chokepoint for this command
          // type's own enablement check, using the same command id and its
          // receipt-replay exemption, so no separate assert runs here.
          const accountWorkspace =
            autoTarget === undefined
              ? undefined
              : {
                  ...autoTarget.workspace,
                  ...(workspaceStrategy === undefined
                    ? { parentWorktreePath: parent.thread.worktreePath }
                    : {}),
                };
          if (
            workspaceStrategy?.type === "existing_worktree" &&
            accountWorkspace?.worktreePath != null
          )
            workspaceStrategy = {
              ...workspaceStrategy,
              worktreePath: accountWorkspace.worktreePath,
            };
          const dispatch = withAccountLaunchBinding(
            threadManagement.dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId,
              parentThreadId: scope.thread.threadId,
              parentRunId: parentRun.id,
              parentNodeId,
              task: taskPrompt(input),
              ...(title === undefined ? {} : { title }),
              modelSelection: target.modelSelection,
              runtimeMode,
              interactionMode,
              ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
              ...(childProject.commandProjectId === undefined
                ? {}
                : { projectId: childProject.commandProjectId }),
              // awaitTask upgrades a blocking delegation's wake when its wait ends early.
              completionWake: input.mode === "wait" ? "settled_only" : "always",
            }),
            commandId,
            autoTarget?.binding,
            accountWorkspace,
          ).pipe(
            Effect.mapError((error) =>
              error._tag === "ThreadManagementProviderInstanceDisabledError"
                ? threadManagementFailure(error)
                : failure(
                    "orchestration_error",
                    `Unable to create delegated task: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
            ),
          );
          return { dispatch, accountWorkspace };
        },
      );
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const admission = yield* delegatedTaskLanes.withLock(
            commandId,
            Effect.gen(function* () {
              const prepared = yield* restore(prepareDispatch());
              if (prepared.replay !== undefined) return prepared.replay;
              const { dispatch, accountWorkspace } = prepared;
              // Keep the commit, preparation and wait handoff under the same interrupt mask.
              const result = yield* dispatch;
              if (result.replayed) {
                // A different writer won after the initial receipt lookup. Verify its
                // recorded owner and visible child before returning a read-only result.
                const replay = yield* readAcceptedTask;
                if (!replay)
                  return yield* failure(
                    "orchestration_error",
                    "The delegated task receipt is missing.",
                  );
                return { ...replay, readOnly: true };
              }
              const taskEvent = result.storedEvents.find(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.origin === "app_owned",
              );
              if (taskEvent?.event.type !== "subagent.updated") {
                return yield* failure(
                  "orchestration_error",
                  "Delegated task command did not produce a task projection.",
                );
              }
              const taskId = taskEvent.event.payload.id;
              const childThreadId = taskEvent.event.payload.childThreadId;
              const childRunEvent = result.storedEvents.find(
                (stored) =>
                  stored.event.type === "run.created" && stored.event.threadId === childThreadId,
              );
              if (
                childThreadId !== null &&
                childRunEvent?.event.type === "run.created" &&
                childRunEvent.event.payload.workspacePreparation !== undefined
              ) {
                yield* threadLaunch.prepareRun({
                  commandId,
                  threadId: childThreadId,
                  runId: childRunEvent.event.payload.id,
                  ...(accountWorkspace === undefined ? {} : { accountWorkspace }),
                });
              }
              return { taskId, readOnly: false, replayOwnerRunId: undefined };
            }),
          );
          const { taskId, replayOwnerRunId } = admission;
          if (admission.readOnly) return yield* restore(readTask(scope, taskId));
          return yield* input.mode === "wait"
            ? awaitTask(scope, taskId, key, input.timeoutMs, restore, replayOwnerRunId)
            : restore(readTask(scope, taskId, { source: "delegate_task", replayOwnerRunId }));
        }),
      );
    }),
    lookupDelegatedTask: Effect.fn("OrchestratorMcpService.lookupDelegatedTask")(
      function* (callerScope, input) {
        const scope = yield* requireThreadScope(callerScope, "t3_delegate_task_lookup");
        return yield* remoteDelegation.lookup(scope, input);
      },
    ),
    taskStatus: Effect.fn("OrchestratorMcpService.taskStatus")(function* (callerScope, taskId) {
      const scope = yield* requireThreadScope(callerScope, "task_status");
      const result = yield* readTask(scope, taskId, {
        source: "task_status",
      });
      if (
        result.childThreadId === null ||
        result.remoteChild !== undefined ||
        accountRoutingControl === undefined
      )
        return result;
      const child = yield* loadTargetThread(scope, result.childThreadId).pipe(Effect.option);
      return Option.isSome(child)
        ? { ...result, ...(yield* routingAdvisory(child.value.thread)) }
        : result;
    }),
    listTasks: Effect.fn("OrchestratorMcpService.listTasks")(function* (callerScope, input = {}) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope, "task_list");
      return yield* readParentTaskRoster(scope, input, {
        threadManagement,
        remoteDelegation,
        loadParentSubagents: (threadId) =>
          loadThreadRecords(threadId, ["subagents"]).pipe(Effect.map(({ subagents }) => subagents)),
        hasOutgoingDependencies: (threadId) =>
          resultDependencies === undefined
            ? Effect.succeed(false)
            : resultDependencies.duties(threadId).pipe(
                NodeSqliteClient.readOnly,
                Effect.map((duties) => duties.outgoing > 0),
                Effect.mapError(unavailable),
              ),
        delegatedTaskRun,
        taskStatusForRun,
        pendingTaskApproval,
        mapThreadManagementError: threadManagementFailure,
      });
    }),
    cancelTask: Effect.fn("OrchestratorMcpService.cancelTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_cancel");
      yield* requireCapability(scope);
      const parentTask = yield* loadOwnedTask(scope, input.taskId);
      const { childThreadId } = parentTask;
      // Record linked cancellation before any peer status or receipt lookup.
      if (childThreadId === null) {
        return yield* remoteDelegation.cancel(scope, parentTask, input);
      }
      const current = yield* readTask(scope, input.taskId);
      const key = yield* requestKey(input.clientRequestId);
      const parentProjection = yield* loadThreadRecords(scope.thread.threadId, []);
      // Cancelling stops the child and every task under it, each a write to a
      // thread its user may have raised above the parent's modes since it was
      // delegated. All of them are checked before anything is stopped.
      const assertStoppable = Effect.fn("OrchestratorMcpService.assertStoppable")(function* (
        threadId: ThreadId,
      ): Effect.fn.Return<void, OrchestratorMcpFailure> {
        const shell = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        if (shell !== null && shell.deletedAt === null) {
          yield* resolveRuntimeMode(parentProjection.thread.runtimeMode, shell.runtimeMode);
          yield* resolveInteractionMode(
            parentProjection.thread.interactionMode,
            shell.interactionMode,
          );
        }
        const childThreadIds = yield* threadManagement
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError(threadManagementFailure));
        for (const childThreadId of childThreadIds) {
          yield* assertStoppable(childThreadId);
        }
      });
      const disposeCompletionDelivery =
        parentTask.completionDelivery?.state === "disposed"
          ? Effect.void
          : threadManagement
              .dispatch({
                type: "delegated_task.completion-delivery.dispose",
                commandId: stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "cancel-task-completion-delivery",
                }),
                parentThreadId: scope.thread.threadId,
                taskId: input.taskId,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to dispose delegated task ${input.taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              );
      // An answer to the open original task's question starts a run without a task id.
      const isTaskRun = (
        child: Pick<OrchestrationV2ThreadProjection, "thread">,
        run: OrchestrationV2Run,
      ) =>
        run.delegatedTaskId === input.taskId ||
        run.id === current.childRunId ||
        (!isTerminalTaskStatus(current.status) &&
          run.delegatedTaskId === undefined &&
          run.userMessageId.startsWith("async-answer:") &&
          child.thread.forkedFrom?.type === "node" &&
          child.thread.forkedFrom.nodeId === input.taskId);
      const stopChild = Effect.gen(function* () {
        yield* hostAdmission.cancelHeld({
          threadId: childThreadId,
          runId: current.childRunId,
        });
        const commandId = stableCommandId({ scope, requestKey: key, operation: "cancel-task" });
        const reason = agentStopReason(input.reason);
        const command = {
          type: "thread.stop" as const,
          commandId,
          threadId: childThreadId,
          stopDelegatedTasks: false,
          reason,
          stoppedBy: { threadId: scope.thread.threadId },
        };
        yield* threadManagement
          .cancelDelegatedTask({
            parentThreadId: scope.thread.threadId,
            taskId: input.taskId,
            command,
            stopDescendants: (remoteDispatch) =>
              assertStoppable(childThreadId).pipe(
                Effect.andThen(
                  threadManagement.stopDelegatedTasks({
                    threadId: childThreadId,
                    commandId,
                    reason,
                    stoppedBy: command.stoppedBy,
                    remoteDispatch,
                  }),
                ),
              ),
          })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "OrchestratorMcpFailure"
                ? error
                : failure(
                    "task_not_cancellable",
                    `Unable to stop delegated task ${input.taskId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
            ),
          );
        const stopped = yield* threadManagement
          .getThreadRecords(childThreadId, ["runs"], { runStatuses: ["queued"] })
          .pipe(Effect.mapError(threadManagementFailure));
        if (stopped.runs.length === 0) return;
        const { messages } = yield* threadManagement
          .getThreadRecords(childThreadId, ["messages"], {
            messageIds: stopped.runs.map((run) => run.userMessageId),
            messageRoles: ["user"],
          })
          .pipe(Effect.mapError(threadManagementFailure));
        const parentMessageIds = new Set(
          messages
            .filter((message) => message.senderThreadId === scope.thread.threadId)
            .map((message) => message.id),
        );
        for (const run of stopped.runs) {
          if (
            run.status !== "queued" ||
            (!isTaskRun(stopped, run) && !parentMessageIds.has(run.userMessageId))
          )
            continue;
          // Stop preserves the queue for Resume. Cancelling a task removes its queued turns
          // and follow-ups from its parent, including held ones.
          yield* threadManagement
            .dispatch({
              type: "queued-run.cancel",
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: `cancel-task-queued-run:${run.id}`,
              }),
              threadId: childThreadId,
              runId: run.id,
            })
            .pipe(Effect.mapError(threadManagementFailure));
        }
      });
      // Checked at first acceptance; a user raising one of these threads meanwhile is
      // caught again under that thread's lock, which leaves it running.
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const stopWithinLimit = stopChild.pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: parentProjection.thread.runtimeMode,
          interactionMode: parentProjection.thread.interactionMode,
          refused,
        }),
        Effect.catch((error) =>
          Effect.flatMap(Ref.get(refused), (refusal) =>
            Effect.fail(
              refusal === undefined
                ? error
                : failure(
                    refusal.mode === "runtime"
                      ? "runtime_mode_escalation_denied"
                      : "interaction_mode_escalation_denied",
                    `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's; its user changed it while the task was being cancelled.`,
                  ),
            ),
          ),
        ),
      );
      // A follow-up that lost its child run stays running on the parent, while its
      // status here comes from the child's last run. Stop on the parent cancels that task.
      const cancelOrphan = Effect.gen(function* () {
        if (parentTask?.runId == null || !isOrchestrationV2WorkActive(parentTask.status))
          return false;
        yield* threadManagement.dispatch({
          type: "subagent.stop",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "cancel-task-orphan",
          }),
          threadId: scope.thread.threadId,
          runId: parentTask.runId,
          subagentId: parentTask.id,
        });
        const { subagents } = yield* threadManagement.getThreadRecords(
          scope.thread.threadId,
          ["subagents"],
          { subagentIds: [input.taskId] },
        );
        return subagents.some((task) => task.id === input.taskId && task.status === "cancelled");
      }).pipe(Effect.mapError(threadManagementFailure));
      if (isTerminalTaskStatus(current.status)) {
        // The child can still run work for another turn, so it is stopped either way.
        yield* stopWithinLimit;
        const cancelled = yield* cancelOrphan;
        yield* disposeCompletionDelivery;
        return {
          taskId: input.taskId,
          status: cancelled ? "cancelled" : current.status,
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      const child = yield* loadThreadRecords(childThreadId, ["runs"], {
        runStatuses: [...ThreadManagementService.ACTIVE_RUN_STATUSES, "queued"],
      });
      if (
        !current.hasPendingQuestion &&
        current.workState !== "waiting_for_children" &&
        ThreadManagementService.latestActiveRun(child) === undefined &&
        !child.runs.some((run) => run.status === "queued" && isTaskRun(child, run))
      ) {
        if (yield* cancelOrphan) return { taskId: input.taskId, status: "cancelled" };
        return yield* failure(
          "task_not_cancellable",
          `Delegated task ${input.taskId} has no interruptible child run.`,
        );
      }
      yield* stopWithinLimit;
      yield* disposeCompletionDelivery.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
            taskId: input.taskId,
            cause,
          }),
        ),
      );
      return {
        taskId: input.taskId,
        status: "cancel_requested",
      };
    }),
    createThreads: Effect.fn("OrchestratorMcpService.createThreads")(
      function* (callerScope, input) {
        const inheritedDispatchLimit = yield* Effect.serviceOption(DispatchModeLimit).pipe(
          Effect.map(Option.getOrUndefined),
        );
        const { scope, parent } = yield* loadThreadCaller(callerScope, "create_threads");
        const parentRun = ThreadManagementService.latestActiveRun(parent);
        if (
          parent.thread.deletedAt != null ||
          parent.thread.archivedAt != null ||
          parentRun === undefined ||
          parentRun.rootNodeId === null ||
          parentRun.providerInstanceId !== scope.thread.providerInstanceId
        ) {
          return yield* failure(
            "parent_not_active",
            "Thread creation requires an active run owned by this MCP provider session.",
          );
        }
        const parentNodeId = parentRun.rootNodeId;
        const key = yield* requestKey(input.clientRequestId);
        // Jones: created threads are keyed by the calling thread, not its credential.
        const keyScope = callerKeyScope(scope);
        const created = yield* Effect.forEach(
          input.threads,
          (request, index) =>
            Effect.gen(function* () {
              const commandId = stableCommandId({
                scope: keyScope,
                requestKey: key,
                operation: "create-thread",
                index,
              });
              const threadId = yield* batchThreadId(
                digest,
                threadManagement,
                commandId,
                stableThreadId({ scope: keyScope, requestKey: key, index }),
              );
              const createCommand = {
                type: "thread.create" as const,
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                commandId,
                threadId,
                projectId: parent.thread.projectId,
                ...(request.title?.trim() ? { titleRenamed: true } : {}),
                ...(parent.thread.toolOverrides === undefined
                  ? {}
                  : { toolOverrides: parent.thread.toolOverrides }),
                title: threadTitle({
                  parentTitle: parent.thread.title,
                  prompt: request.prompt,
                  title: request.title,
                  index,
                }),
                modelSelection: parent.thread.modelSelection,
                runtimeMode: parent.thread.runtimeMode,
                interactionMode: parent.thread.interactionMode,
                branch: parent.thread.branch,
                worktreePath: parent.thread.worktreePath,
                ...(parent.thread.linkOrigin === undefined
                  ? {}
                  : { linkOrigin: parent.thread.linkOrigin }),
                launchedFrom: { threadId: scope.thread.threadId },
              };
              let creation = yield* acceptedReplay(threadManagement, createCommand);
              let freshAdmission:
                | {
                    readonly target: ResolvedTarget;
                    readonly runtimeMode: RuntimeMode;
                    readonly interactionMode: ProviderInteractionMode;
                  }
                | undefined;
              if (creation === undefined) {
                const target = yield* resolveTargetRechecking({
                  parent,
                  target: request.target,
                  providers: yield* loadProviders,
                  cwd: yield* parentWorkspaceCwd(parent),
                });
                const runtimeMode = yield* resolveRuntimeMode(
                  parent.thread.runtimeMode,
                  request.runtimeMode,
                  target,
                );
                const interactionMode = yield* resolveInteractionMode(
                  parent.thread.interactionMode,
                  request.interactionMode,
                );
                freshAdmission = { target, runtimeMode, interactionMode };
                yield* assertTargetEnabledForProject(parent, commandId, target);
                if (Option.isSome(linkedThreads))
                  yield* linkedThreads.value
                    .claimLaunch({
                      from: { environmentId: scope.environmentId, threadId: scope.thread.threadId },
                      toThreadId: threadId,
                      launchCommandId: commandId,
                      actor: { type: "thread", threadId: scope.thread.threadId },
                    })
                    .pipe(
                      Effect.mapError(() =>
                        failure("orchestration_error", "Unable to record the launch link."),
                      ),
                    );
                creation = yield* SpawnGroup.besideLinkedLaunches(
                  threadManagement,
                  scope.thread.threadId,
                  threadManagement.dispatch({
                    ...createCommand,
                    ...(request.prompt === undefined
                      ? {}
                      : {
                          initialMessage: {
                            senderThreadId: scope.thread.threadId,
                            messageId: stableMessageId({ scope: keyScope, requestKey: key, index }),
                            text: request.prompt,
                            attachments: [],
                          },
                        }),
                    modelSelection: target.modelSelection,
                    runtimeMode,
                    interactionMode,
                  }),
                  (result) =>
                    result.storedEvents
                      .map(({ event }) => event)
                      .find((event) => event.type === "thread.created")?.payload.group,
                ).pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to create thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
              }
              // The create key owns this recorded binding, even if the child or
              // parent's saved defaults have changed since its acceptance.
              const binding = yield* recordedCreation(creation, threadId);
              if (binding.projectId !== parent.thread.projectId)
                return yield* failure(
                  "orchestration_error",
                  "The recorded creation belongs to another project.",
                );
              const child = yield* loadTargetThread(scope, threadId);
              const resolvedModelSelection = binding.modelSelection;
              // Keep the admitted provider and model. A user can configure the empty
              // child's session before its first prompt, without changing that binding.
              const saved = child.thread.modelSelection;
              const promptSelection =
                saved.instanceId === resolvedModelSelection.instanceId &&
                saved.model === resolvedModelSelection.model
                  ? saved
                  : resolvedModelSelection;
              const messageId = stableMessageId({ scope: keyScope, requestKey: key, index });
              if (
                request.prompt !== undefined &&
                !creation.storedEvents.some(({ event }) => event.type === "run.created")
              ) {
                const messageCommand = {
                  type: "message.dispatch" as const,
                  createdBy: "agent" as const,
                  creationSource: "mcp" as const,
                  commandId: stableCommandId({
                    scope: keyScope,
                    requestKey: key,
                    operation: "dispatch-thread",
                    index,
                  }),
                  threadId,
                  senderThreadId: scope.thread.threadId,
                  messageId,
                  text: request.prompt,
                  attachments: [],
                  modelSelection: promptSelection,
                  dispatchMode: { type: "start_immediately" as const },
                };
                const messageReplay = yield* acceptedReplay(threadManagement, messageCommand);
                if (messageReplay !== undefined) {
                  yield* recordedMessage(messageReplay, threadId, messageId, scope.thread.threadId);
                } else {
                  // Creation alone is no authority for a new first message.
                  // Validate its original binding against today's catalog and
                  // intersect request/caller ceilings at the locked dispatch.
                  const admitted =
                    freshAdmission !== undefined &&
                    modelSelectionsEqual(
                      freshAdmission.target.modelSelection,
                      resolvedModelSelection,
                    )
                      ? freshAdmission
                      : undefined;
                  const target =
                    admitted?.target ??
                    (yield* resolveTargetRechecking({
                      parent: {
                        thread: { ...parent.thread, modelSelection: resolvedModelSelection },
                      },
                      target: {
                        providerInstanceId: resolvedModelSelection.instanceId,
                        // Keep inheritance only while the original binding is still the parent's.
                        ...(request.target?.model === undefined &&
                        modelSelectionsEqual(parent.thread.modelSelection, resolvedModelSelection)
                          ? {}
                          : { model: resolvedModelSelection.model }),
                        ...(resolvedModelSelection.options === undefined
                          ? {}
                          : { options: resolvedModelSelection.options }),
                      },
                      providers: yield* loadProviders,
                      cwd: yield* parentWorkspaceCwd(parent),
                    }));
                  const runtimeMode =
                    admitted?.runtimeMode ??
                    (yield* resolveRuntimeMode(
                      parent.thread.runtimeMode,
                      request.runtimeMode,
                      target,
                    ));
                  const interactionMode =
                    admitted?.interactionMode ??
                    (yield* resolveInteractionMode(
                      parent.thread.interactionMode,
                      request.interactionMode,
                    ));
                  const refused =
                    inheritedDispatchLimit?.refused ??
                    (yield* Ref.make<DispatchModeRefusal | undefined>(undefined));
                  yield* threadManagement.dispatch(messageCommand).pipe(
                    Effect.provideService(DispatchModeLimit, {
                      runtimeMode:
                        inheritedDispatchLimit !== undefined &&
                        runtimeModeRank(inheritedDispatchLimit.runtimeMode) <
                          runtimeModeRank(runtimeMode)
                          ? inheritedDispatchLimit.runtimeMode
                          : runtimeMode,
                      interactionMode:
                        inheritedDispatchLimit !== undefined &&
                        interactionModeRank(inheritedDispatchLimit.interactionMode) <
                          interactionModeRank(interactionMode)
                          ? inheritedDispatchLimit.interactionMode
                          : interactionMode,
                      refused,
                    }),
                    Effect.catch((error) =>
                      Effect.flatMap(Ref.get(refused), (refusal) =>
                        Effect.fail(
                          refusal === undefined
                            ? error
                            : failure(
                                refusal.mode === "runtime"
                                  ? "runtime_mode_escalation_denied"
                                  : "interaction_mode_escalation_denied",
                                `Thread ${refusal.threadId} runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above the modes allowed for this request.`,
                              ),
                        ),
                      ),
                    ),
                    Effect.mapError((error) =>
                      error._tag === "OrchestratorMcpFailure"
                        ? error
                        : error._tag === "ThreadManagementProviderInstanceDisabledError"
                          ? threadManagementFailure(error)
                          : failure(
                              "orchestration_error",
                              `Unable to start thread ${index + 1}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                            ),
                    ),
                    Effect.catch((error) =>
                      Effect.flatMap(Ref.get(refused), (refusal) =>
                        Effect.fail(
                          refusal === undefined
                            ? error
                            : failure(
                                refusal.mode === "runtime"
                                  ? "runtime_mode_escalation_denied"
                                  : "interaction_mode_escalation_denied",
                                `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's.`,
                              ),
                        ),
                      ),
                    ),
                  );
                }
              }
              const projection = yield* loadThreadRecords(threadId, ["runs"]);
              const run = projection.runs.at(-1);
              yield* threadManagement
                .dispatch({
                  type: "thread.created.record",
                  commandId: stableCommandId({
                    scope: keyScope,
                    requestKey: key,
                    operation: "record-created-thread",
                    index,
                  }),
                  parentThreadId: scope.thread.threadId,
                  parentRunId: parentRun.id,
                  parentNodeId,
                  targetThreadId: threadId,
                  targetRunId: run?.id ?? null,
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to record thread ${index + 1} in the parent timeline: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                    ),
                  ),
                );
              return {
                threadId,
                link: formatThreadLink(
                  { environmentId: scope.environmentId, threadId },
                  projection.thread.title,
                ),
                runId: run?.id ?? null,
                status: run?.status ?? "idle",
                title: projection.thread.title,
                createdBy: projection.thread.createdBy,
                creationSource: projection.thread.creationSource,
                providerInstanceId: resolvedModelSelection.instanceId,
                model: resolvedModelSelection.model,
              } satisfies OrchestratorMcpCreatedThread;
            }),
          { concurrency: 1 },
        );
        return { threads: created };
      },
    ),
    listThreads: Effect.fn("OrchestratorMcpService.listThreads")(function* (scope, input) {
      const { parent } = yield* loadCaller(scope, []);
      const projectId = input.allProjects
        ? null
        : yield* resolveProjectTarget(
            scope,
            parent,
            input.projectId,
            failure(
              "target_required",
              scope.client?.linked === true
                ? "Pass projectId, or allProjects: true for every project, explicitly for calls to a linked environment."
                : "Pass projectId, or allProjects: true for every project. This MCP client is not running inside a T3 thread.",
            ),
          );
      if (!input.allProjects && input.projectId !== undefined) {
        yield* requireProject(input.projectId);
      }
      const listFailure = (error: unknown) =>
        failure("orchestration_error", `Unable to list threads: ${errorMessage(error)}`);
      const archived = input.archived === true;
      // An empty list is no filter: clients that fill every optional field send `[]`.
      const statuses =
        input.statuses === undefined || input.statuses.length === 0
          ? null
          : new Set(input.statuses);
      const threadId =
        input.clientRequestId === undefined
          ? undefined
          : ThreadId.make(
              yield* launchCommandId(scope.requestNamespace, input.clientRequestId).pipe(
                Effect.provideService(Digest.Digest, digest),
              ),
            );
      const liveCandidatesOnly =
        !archived &&
        statuses !== null &&
        [...statuses].every((status) => LIVE_LISTED_THREAD_STATUSES.has(status));
      const cursor = input.cursor ?? 0;
      const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
      const excludeLocalSubagents = input.excludeLocalSubagents === true;
      const canPageFromIndex =
        threadId === undefined &&
        input.includeSubagents !== false &&
        input.titleContains === undefined &&
        input.settled === undefined &&
        statuses === null &&
        input.snoozed === undefined;
      const nowMs = yield* Clock.currentTimeMillis;
      // Shells are the costly part, so build them only for the threads the page needs.
      const readShells = (threads: ReadonlyArray<{ readonly id: ThreadId }>) =>
        threads.length === 0
          ? Effect.succeed(Effect.succeed([]))
          : threadManagement
              .readShellSnapshot({
                location: archived ? "archive" : "active",
                threadIds: threads.map(({ id }) => id),
              })
              .pipe(
                Effect.map(
                  Effect.map((snapshot) =>
                    archived ? snapshot.archivedThreads : snapshot.threads,
                  ),
                ),
              );
      const readPage = Effect.gen(function* () {
        if (canPageFromIndex) {
          const listing = yield* threadManagement.listActiveThreadPage({
            projectId,
            archived,
            cursor,
            limit,
            excludeLocalSubagents,
          });
          return {
            total: listing.total,
            counted: listing.threads,
            decided: [],
            decodeShells: yield* readShells(listing.threads),
          };
        }
        const listing = yield* threadManagement.listProjectThreads({
          threadId,
          projectId: projectId ?? undefined,
          includeSubagents: input.includeSubagents !== false,
          excludeLocalSubagents,
          archived,
          // The index can rule out inactive threads. Shells still determine the exact status.
          liveCandidatesOnly,
          statuses: statuses === null || liveCandidatesOnly ? undefined : [...statuses],
        });
        const titleContains =
          input.titleContains === undefined ? undefined : foldSearchText(input.titleContains);
        // Only a snooze that ends later can hold.
        const maySnooze = ({ snoozedUntil }: ActiveThreadListEntry) =>
          snoozedUntil != null && DateTime.toEpochMillis(snoozedUntil) > nowMs;
        const candidates = listing
          .filter(
            (thread) =>
              input.settled === undefined || threadSettlement(thread).settled === input.settled,
          )
          .filter(
            (thread) =>
              titleContains === undefined || foldSearchText(thread.title).includes(titleContains),
          )
          .filter((thread) => input.snoozed !== true || maySnooze(thread))
          .filter(
            ({ knownStatus }) =>
              statuses === null || knownStatus === undefined || statuses.has(knownStatus),
          );
        // Status and snooze state are derived from the shell where the listing cannot settle them.
        const undecided = candidates.filter(
          (thread) =>
            (statuses !== null && thread.knownStatus === undefined) ||
            (input.snoozed !== undefined && maySnooze(thread)),
        );
        const undecidedIds = new Set(undecided.map(({ id }) => id));
        const decided = (yield* Effect.flatten(readShells(undecided)))
          .filter((thread) => statuses === null || statuses.has(listedThreadStatus(thread)))
          .filter(
            (thread) => input.snoozed === undefined || isSnoozed(thread, nowMs) === input.snoozed,
          );
        const decidedIds = new Set(decided.map(({ id }) => id));
        const matches = candidates.filter(({ id }) => !undecidedIds.has(id) || decidedIds.has(id));
        const counted = matches.slice(cursor, cursor + limit);
        return {
          total: matches.length,
          counted,
          decided,
          decodeShells: yield* readShells(counted.filter(({ id }) => !decidedIds.has(id))),
        };
      });
      // One snapshot for every read, so a run that starts meanwhile cannot make a row contradict
      // the filter or the total. `cursor` counts `counted`, which includes threads with no shell.
      const { total, counted, decided, decodeShells } = yield* (
        Option.isSome(dependencySql) ? dependencySql.value.withTransaction(readPage) : readPage
      ).pipe(NodeSqliteClient.readOnly, Effect.mapError(listFailure));
      const shells = new Map(
        [...decided, ...(yield* decodeShells.pipe(Effect.mapError(listFailure)))].map((shell) => [
          shell.id,
          shell,
        ]),
      );
      const page = counted.flatMap(({ id }) => shells.get(id) ?? []);
      const currentThreadId = parent?.thread.id ?? null;
      const waitingOnByThread =
        resultDependencies === undefined
          ? undefined
          : Map.groupBy(
              yield* resultDependencies
                .dependenciesForThreads(
                  page.map((shell) => shell.id),
                  { activeOnly: true },
                )
                .pipe(NodeSqliteClient.readOnly, Effect.mapError(unavailable)),
              (dependency) => dependency.waiterThreadId,
            );
      const rows = yield* Effect.forEach(
        page,
        (shell) =>
          Effect.gen(function* () {
            const item = {
              ...listItemFromShell(scope, shell, nowMs),
              ...(waitingOnByThread === undefined
                ? {}
                : {
                    waitingOn: (waitingOnByThread.get(shell.id) ?? []).slice(
                      0,
                      THREAD_LIST_ROSTER_LIMIT,
                    ),
                  }),
            };
            const fullItem =
              !Object.hasOwn(threadManagement, "observeThreadActivity") ||
              threadManagement.observeThreadActivity === undefined
                ? item
                : {
                    ...item,
                    activityObservation: yield* threadManagement.observeThreadActivity(shell.id, {
                      preloadedShell: shell,
                    }),
                  };
            return threadListRowFor(scope, projectId, fullItem);
          }),
        { concurrency: 4 },
      );
      const kept = threadListRowsWithinBudget({ projectId, currentThreadId, total }, rows);
      // A page cut short for size resumes at the first thread left out.
      const leftOut = page.at(kept);
      const resumeAt =
        leftOut === undefined
          ? cursor + limit
          : cursor + counted.findIndex(({ id }) => id === leftOut.id);
      return {
        projectId,
        currentThreadId,
        threads: rows.slice(0, kept),
        nextCursor: resumeAt < total ? resumeAt : null,
        total,
      } satisfies OrchestratorMcpThreadListResult;
    }),
    readThread: Effect.fn("OrchestratorMcpService.readThread")(function* (scope, input) {
      const requestedRunLimit =
        input.runLimit ??
        (input.itemId !== undefined || input.afterPosition !== undefined
          ? 0
          : DEFAULT_THREAD_RUN_LIMIT);
      const { parent, target, shell, runCount } = yield* loadReadableThread(
        scope,
        input.threadId,
        requestedRunLimit,
      );
      const view = input.view ?? "messages";
      const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
      const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
      const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
      const visible = yield* threadManagement
        .getTimelinePage(shell.id, {
          ...(input.afterPosition === undefined ? {} : { afterPosition: input.afterPosition }),
          ...(newestFirst
            ? { beforePosition: input.beforePosition ?? Number.POSITIVE_INFINITY }
            : {}),
          limit,
          view,
          ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
        })
        .pipe(Effect.mapError(threadRecordFailure("timeline")));
      const { itemId } = input;
      const exactActivity = view === "activity" && itemId !== undefined;
      let timeline = visible;
      if (
        exactActivity &&
        visible.items.length === 0 &&
        sideChatContextThreadId(target.thread.lineage) !== null &&
        target.thread.forkedFrom?.type === "run"
      ) {
        const { contextHandoffs } = yield* threadManagement
          .getThreadRecords(shell.id, ["contextHandoffs"], { fullHandoffOmittingItemId: itemId })
          .pipe(Effect.mapError(threadRecordFailure("timeline")));
        // The handoff records fork-time visibility. Live timelines hide side chat prefixes
        // and runs the source later rewound, even when a descendant inherited them.
        if (contextHandoffs.length > 0) {
          const seen = new Set([shell.id]);
          let current = target.thread;
          while (current.forkedFrom?.type === "run" && !seen.has(current.forkedFrom.threadId)) {
            const { threadId } = current.forkedFrom;
            seen.add(threadId);
            const source: Pick<OrchestrationV2ThreadProjection, "thread" | "turnItems"> | null =
              yield* loadTargetThread(scope, threadId, itemId).pipe(
                Effect.catchIf(
                  (error) => error.code === "thread_not_found",
                  () => Effect.succeed(null),
                ),
              );
            if (source === null) break;
            const item: OrchestrationV2TurnItem | undefined = source.turnItems[0];
            if (item?.id === itemId) {
              const row = {
                sourceThreadId: threadId,
                sourceItemId: itemId,
                position: item.ordinal,
                item,
              };
              timeline = { ...visible, items: [{ ...row, visibility: "inherited" }] };
              break;
            }
            current = source.thread;
          }
        }
      }
      const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
      for (const row of timeline.items) {
        if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
        const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
        ids.push(row.item.messageId);
        messageIdsByThread.set(row.sourceThreadId, ids);
      }
      const sourceMessages = yield* Effect.forEach(
        [...messageIdsByThread],
        ([threadId, messageIds]) =>
          threadManagement.getThreadRecords(threadId, ["messages"], { messageIds }).pipe(
            Effect.map((records) => [threadId, records.messages] as const),
            Effect.mapError(threadRecordFailure("messages")),
          ),
        { concurrency: 1 },
      );
      const messagesByThreadId = new Map(sourceMessages);
      const cancellations =
        requestCancellations === undefined
          ? undefined
          : yield* requestCancellations
              .read(
                timeline.items.flatMap(({ item }) =>
                  item.type === "user_input_request" && item.status === "cancelled"
                    ? [item.requestId]
                    : [],
                ),
              )
              .pipe(NodeSqliteClient.readOnly, Effect.mapError(unavailable));
      const firstPage =
        input.afterPosition === undefined &&
        input.itemId === undefined &&
        (input.beforePosition === undefined || input.beforePosition >= timeline.totalItems);
      const thread = {
        ...threadDetail(
          scope,
          target,
          runCount,
          timeline.totalItems,
          shell,
          yield* Clock.currentTimeMillis,
          firstPage,
        ),
        ...(yield* guardState(shell.id).pipe(Effect.mapError(unavailable))),
      };
      const effectiveRunLimit = input.runLimit ?? (firstPage ? DEFAULT_THREAD_RUN_LIMIT : 0);
      const recentRuns =
        effectiveRunLimit === 0
          ? []
          : target.runs
              .toSorted((left, right) => right.ordinal - left.ordinal)
              .slice(0, effectiveRunLimit)
              .map((run) => threadRun(target, run));
      const pageFor = (read: OrchestratorMcpThreadReadResult): OrchestratorMcpThreadReadPage =>
        input.contentEvidence !== undefined ? read : threadReadPageFor(scope, input, read);
      let items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
      let start: number;
      // Listing activity stays lightweight. An exact read pages the selected snapshot
      // through the same redaction, character and response byte limits as tool text.
      const savedHtml =
        view === "activity" &&
        input.itemId !== undefined &&
        input.contentEvidence === undefined &&
        timeline.items.length === 1
          ? yield* readSideChatRender(parent?.thread.id, shell, input.itemId, timeline.items[0])
          : undefined;
      const rows = timeline.items.map((row) => ({
        row,
        messagesByThreadId,
        cancellations,
        savedHtml,
      }));
      if (input.contentEvidence !== undefined) {
        const rendered = rows.map((row) =>
          timelineItem(
            prepareTimelineItem({
              ...row,
              maxChars: Number.MAX_SAFE_INTEGER,
              pastedTextSources: "",
            }),
          ),
        );
        const offset = input.itemId === undefined ? 0 : (input.textOffset ?? 0);
        const admission = admitThreadEvidencePage({
          items: rendered.map((item) => ({
            ...item,
            text: item.text === null ? null : item.text.slice(offset),
          })),
          maxChars,
          newestFirst,
          budgetBytes: Math.max(
            THREAD_RESULT_MAX_BYTES / 2,
            THREAD_RESULT_MAX_BYTES -
              jsonBytes({
                thread,
                recentRuns,
                items: [],
                nextPosition: null,
                hasMore: false,
                earlierPosition: null,
                note: THREAD_READ_TRUNCATED_NOTE,
              }),
          ),
        });
        if (Result.isFailure(admission)) return yield* admission.failure;
        start = admission.success.start;
        const prepared = prepareThreadContentEvidence({
          request: input,
          environmentId: scope.environmentId,
          items: rendered.slice(start, start + admission.success.items.length),
          maxChars,
          hasMore: timeline.hasMore || admission.success.items.length < rendered.length,
        });
        if (Result.isFailure(prepared)) return yield* prepared.failure;
        items = prepared.success;
      } else {
        const ordinaryPage = timelineItemsWithinBudget(
          {
            thread,
            recentRuns,
            nextPosition: null,
            hasMore: timeline.hasMore,
            ...(timeline.hasEarlier ? { earlierPosition: 0 } : {}),
            note: THREAD_READ_TRUNCATED_NOTE,
          },
          rows.map((row) => ({
            ...row,
            maxChars,
            pastedTextSources:
              exactActivity && row.row.item.type === "user_message"
                ? ContextHandoffService.pastedTextSources(row.row.item, attachmentsDir)
                : "",
            ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
          })),
          newestFirst,
          pageFor,
        );
        items = ordinaryPage.items;
        start = ordinaryPage.start;
      }
      const page = timeline.items.slice(start, start + items.length);
      const dependencyRoster =
        resultDependencies === undefined ||
        !(yield* resultDependencies.available.pipe(Effect.mapError(unavailable)))
          ? undefined
          : {
              waitingOn: yield* resultDependencies
                .dependencies(input.threadId)
                .pipe(Effect.mapError(unavailable)),
              owedRequests: yield* resultDependencies
                .requests(input.threadId)
                .pipe(Effect.mapError(unavailable)),
            };
      const remoteObservation =
        input.childProgressForRunId === undefined
          ? undefined
          : yield* readObservation(scope, input.threadId, input.childProgressForRunId);
      // All fallible preparation and final wire sizing precede result acknowledgement.
      // Dependency rosters and negotiated observations count toward evidence's envelope too.
      if (
        input.contentEvidence !== undefined &&
        jsonBytes({
          thread: { ...thread, ...dependencyRoster },
          ...(yield* routingAdvisory(target.thread)),
          recentRuns,
          items,
          remoteMessagePolicy: ObservationSupport.linkedMessagePolicy,
          ...(remoteObservation === undefined ? {} : { remoteObservation }),
          nextPosition: items.at(-1)?.position ?? null,
          hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
          earlierPosition: timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
        }) > THREAD_RESULT_MAX_BYTES
      ) {
        return yield* failure(
          "invalid_request",
          "Content evidence response exceeds the wire budget; request a smaller page.",
        );
      }
      const returnedRunIds = new Set(
        page.filter((row) => row.sourceThreadId === target.thread.id).map((row) => row.item.runId),
      );
      const tasks =
        parent === undefined ||
        target.thread.lineage.parentThreadId !== parent.thread.id ||
        target.thread.lineage.relationshipToParent !== "subagent"
          ? []
          : directAppOwnedChildTasks(
              {
                thread: parent.thread,
                subagents: yield* loadTasks(
                  parent.thread.id,
                  directChildTaskIds(target, returnedRunIds),
                ).pipe(Effect.mapError((error) => ToolFailures.atStage(error, "acknowledge"))),
              },
              target,
              returnedRunIds,
            );
      // A read past the end of an item's text shows the agent nothing to acknowledge.
      const readPastEnd = (input.textOffset ?? 0) > 0 && items.every((item) => !item.text);
      // Negotiated continuation slices do not present the complete result.
      const evidenceContinuation =
        input.contentEvidence !== undefined &&
        input.itemId !== undefined &&
        (input.textOffset ?? 0) > 0;
      if (
        parent !== undefined &&
        scope.thread !== undefined &&
        tasks.length > 0 &&
        !readPastEnd &&
        !evidenceContinuation
      ) {
        for (const task of tasks) {
          const transfer = taskResultTransfer(parent.thread.id, target, task);
          if (transfer === undefined) continue;
          const run =
            transfer.sourcePoint.runId === undefined
              ? delegatedTaskRun(target, task)
              : target.runs.find((run) => run.id === transfer.sourcePoint.runId);
          if (run === undefined || !isTerminalTaskStatus(taskStatusForRun(run))) continue;
          const resultRecords = yield* threadManagement
            .getThreadRecords(target.thread.id, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: [run.id],
              turnItemRunIds: [run.id],
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(threadRecordFailure("acknowledge")));
          if (
            pageIncludesTerminalTaskResult({
              items,
              run,
              target: { ...target, ...resultRecords },
            })
          ) {
            yield* readTask(scope as McpThreadInvocationScope, task.id, {
              source: "t3_thread_read",
            }).pipe(Effect.mapError((error) => ToolFailures.atStage(error, "acknowledge")));
          }
        }
      }
      const latestRun = recentRuns[0];
      const threadHostAdmission =
        latestRun !== undefined &&
        (latestRun.status === "preparing" ||
          latestRun.status === "starting" ||
          latestRun.status === "queued")
          ? yield* hostAdmission.getHoldStatus({
              threadId: target.thread.id,
              runId: latestRun.runId,
            })
          : undefined;
      const earlierPosition =
        timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null;
      if (!readPastEnd) observe?.(view === "messages" ? "agentMessages" : "agentActivity", page);
      return pageFor({
        thread: { ...thread, ...dependencyRoster },
        ...(yield* routingAdvisory(target.thread)),
        recentRuns,
        items,
        remoteMessagePolicy: ObservationSupport.linkedMessagePolicy,
        ...(remoteObservation === undefined ? {} : { remoteObservation }),
        ...(threadHostAdmission === undefined ? {} : { hostAdmission: threadHostAdmission }),
        nextPosition: visible.items.length > 0 ? (items.at(-1)?.position ?? null) : null,
        hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
        ...(earlierPosition === null ? {} : { earlierPosition }),
        ...(items.some((item) => item.textTruncated) ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
      });
    }),
    settleThread: Effect.fn("OrchestratorMcpService.settleThread")(function* (scope, input) {
      yield* requireCapability(scope);
      const threadScope = yield* requireThreadScope(scope, "t3_thread_settle");
      const caller = SelfSettlementCaller.capture(threadScope, threadScope.thread.threadId);
      if (caller === undefined)
        return yield* failure(
          "capability_denied",
          "Self-settlement requires the authenticated provider caller.",
        );
      const intent = yield* SelfSettlementCaller.request(threadManagement, {
        threadId: threadScope.thread.threadId,
        ...caller,
        commandId: stableCommandId({
          scope,
          requestKey: input.clientRequestId,
          operation: `self-settle:${threadScope.thread.threadId}`,
        }),
        ...(input.projectRemaining === undefined
          ? {}
          : { projectRemaining: input.projectRemaining }),
        ...(input.answer === undefined ? {} : { answer: input.answer }),
      }).pipe(Effect.mapError(threadManagementFailure));
      return {
        status: "accepted" as const,
        threadId: threadScope.thread.threadId,
        runId: intent.runId,
        clientRequestId: input.clientRequestId,
      };
    }),
    // The ingress owner already traces and decodes the exact receipt lookup.
    lookupSendReceipt: sendIngress.lookup,
    sendToThread: Effect.fn("OrchestratorMcpService.sendToThread")(function* (scope, input) {
      const key = yield* requestKey(input.clientRequestId);
      const { commandId, messageId } = threadSendIdentity(callerKeyNamespace(scope), key);
      const operation = Effect.gen(function* () {
        const waiterGeneration =
          scope.thread &&
          resultDependencies &&
          (yield* resultDependencies.available.pipe(Effect.mapError(unavailable)))
            ? yield* resultDependencies
                .waiterGeneration(scope.thread.threadId)
                .pipe(Effect.mapError(unavailable))
            : 0;
        const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
        yield* assertLiveCallerForOtherThread(scope, parent, target);
        yield* assertTargetWithinLimits(limits, target.thread, scope.client);
        yield* assertSendableThread(target.thread, parent?.thread.id);

        const mode = input.mode ?? "auto";
        let resultRequest: OpenRequest | undefined;
        if (input.awaitResult === true || input.resultRequest !== undefined) {
          if (
            resultDependencies === undefined ||
            !(yield* resultDependencies.available.pipe(Effect.mapError(unavailable)))
          )
            return yield* failure("capability_denied", "Durable result requests are unavailable.");
          const remote = scope.client?.remoteOrigin;
          if (
            input.resultRequest !== undefined &&
            (scope.client?.linked !== true ||
              remote === undefined ||
              remote.linkSessionId !== scope.client.sessionId)
          )
            return yield* failure(
              "capability_denied",
              "Result descriptors are accepted only from an authenticated linked origin.",
            );
          if (
            input.awaitResult === true &&
            (parent === undefined ||
              parent.thread.id === input.threadId ||
              (target.thread.lineage.relationshipToParent === "subagent" &&
                target.thread.lineage.parentThreadId === parent.thread.id))
          )
            return yield* failure(
              "invalid_request",
              "A result dependency needs a different thread and cannot duplicate this thread's app-owned child task.",
            );
          if (input.awaitResult === true && scope.client?.linked === true)
            return yield* failure(
              "invalid_request",
              "A linked sender must supply the peer result descriptor.",
            );
          if (input.resultRequest !== undefined && remote?.thread === undefined)
            return yield* failure(
              "capability_denied",
              "A linked result request requires its authenticated originating thread.",
            );
          if (!canRequestResult(messageId))
            return yield* failure(
              "invalid_request",
              "The generated result request ID is too long. Nothing was sent.",
            );
          const operationId = input.resultRequest?.operationId ?? `result:${messageId}`;
          resultRequest = {
            requestId: `request:${messageId}`,
            operationId,
            targetThreadId: input.threadId,
            messageId,
            commandId,
            originKind: input.resultRequest === undefined ? "local" : "linked",
            originEnvironmentId:
              input.resultRequest === undefined ? scope.environmentId : remote!.environmentId,
            originThreadId:
              input.resultRequest === undefined
                ? parent!.thread.id
                : ThreadId.make(remote!.thread!.threadId),
            originLabel:
              input.resultRequest === undefined
                ? parent!.thread.title
                : (remote!.thread!.title ?? "Linked thread"),
            ...(input.awaitResult !== true
              ? {}
              : {
                  localDependency: {
                    dependencyId: `dependency:${messageId}`,
                    waiterGeneration,
                    waiterRunId:
                      parent!.runs
                        .filter(ThreadManagementService.isActiveRun)
                        .toSorted((a, b) => b.ordinal - a.ordinal)[0]?.id ?? null,
                    targetLabel: target.thread.title,
                  },
                }),
          };
        }
        if (input.forwardedAttachments !== undefined && attachmentForwarding === undefined)
          return yield* failure(
            "capability_denied",
            "This environment cannot forward attachments.",
          );
        const sender =
          input.forwardedAttachments === undefined
            ? threadManagement
            : {
                sendToThread: (message: Parameters<typeof threadManagement.sendToThread>[0]) =>
                  attachmentForwarding!.send(scope, input, message),
              };
        const body =
          resultRequest === undefined
            ? input.message
            : `Result requested (request ${resultRequest.requestId}). Answer with t3_thread_request_fulfill; ordinary replies do not fulfill this request.\n\n${input.message}`;
        const result = yield* sender
          .sendToThread({
            projectId: target.thread.projectId,
            commandId,
            threadId: input.threadId,
            ...(parent === undefined ? {} : { senderThreadId: parent.thread.id }),
            ...(parent === undefined && scope.client?.senderThread !== undefined
              ? { linkedSender: scope.client.senderThread }
              : {}),
            messageId,
            text: composeAgentMessage({
              body,
              acceptedAt: yield* Clock.currentTimeMillis,
              ...(parent === undefined ? {} : { sender: parent.thread }),
              ...(scope.client?.linked === true
                ? { remoteSender: formatLinkedMessageOrigin(scope.client) }
                : {}),
            }),
            attachments: [],
            mode,
            ...(input.freshContext ? { freshContext: true } : {}),
            ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            Effect.provideService(IncomingLinkedMessage, scope.client?.linked === true),
            Effect.provideService(DependencyCommit, resultRequest),
            Effect.mapError((error) =>
              error._tag === "OrchestratorMcpFailure"
                ? error
                : error._tag === "OrchestratorThreadMessagesBlockedError" ||
                    error._tag === "OrchestratorSteerBlockedByQuestionError" ||
                    error._tag === "OrchestratorSubagentThreadReadOnlyError"
                  ? failure("thread_not_sendable", error.message)
                  : isThreadManagementError(error)
                    ? threadManagementFailure(error)
                    : failure(
                        "orchestration_error",
                        `Unable to send to thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                      ),
            ),
          );
        const acceptedRequest =
          resultRequest === undefined || resultDependencies === undefined
            ? undefined
            : yield* resultDependencies
                .requestByOperation(resultRequest.originEnvironmentId, resultRequest.operationId)
                .pipe(Effect.mapError(unavailable));
        if (
          resultRequest !== undefined &&
          (acceptedRequest === undefined || acceptedRequest.messageId !== messageId)
        )
          return yield* failure(
            "request_conflict",
            "The original send did not accept this result request. Use a new request key for new work.",
          );
        // The key alone names the send, so a replay under it would drop a different message unseen.
        // Compare with what the first send stored, not the message a user may since have edited;
        // with its events pruned, the replay stands.
        const sent = result.dispatch.storedEvents.find(
          ({ event }) => event.type === "message.updated" && event.payload.id === messageId,
        )?.event;
        if (
          result.dispatch.replayed === true &&
          sent?.type === "message.updated" &&
          agentMessageBody(sent.payload.text) !== body
        ) {
          return yield* failure(
            "invalid_request",
            `clientRequestId ${input.clientRequestId} was already used for a different message, so this message was not sent. Use a new clientRequestId.`,
          );
        }
        const acceptedDependency =
          resultRequest?.localDependency === undefined || resultDependencies === undefined
            ? undefined
            : yield* resultDependencies
                .get(resultRequest.localDependency.dependencyId)
                .pipe(Effect.mapError(unavailable));
        return {
          threadId: input.threadId,
          link: threadLinkFor(scope, input.threadId, target.thread.title),
          messageId,
          runId: result.run.id,
          ...(result.run.delegatedTaskId === undefined
            ? {}
            : { taskId: result.run.delegatedTaskId }),
          status: result.run.status,
          delivery: result.delivery,
          ...(result.read === undefined ? {} : { read: result.read }),
          // Fresh and result-asking sends always wait for their own turn, so nothing can deliver them sooner.
          ...(input.mode === "queue" &&
          !input.freshContext &&
          resultRequest === undefined &&
          input.outputSchema === undefined &&
          input.threadId !== parent?.thread.id
            ? {
                next: orchestratorMcpQueueSendNext(result.delivery, {
                  ...(scope.client?.linked === true ? { environmentId: scope.environmentId } : {}),
                  threadId: input.threadId,
                  queuedRunId: result.run.id,
                }),
              }
            : {}),
          ...(acceptedDependency === undefined
            ? {}
            : {
                dependency: {
                  dependencyId: acceptedDependency.dependencyId,
                  requestId: acceptedDependency.requestId,
                  state: acceptedDependency.state,
                },
              }),
        } satisfies OrchestratorMcpThreadSendResult;
      });
      return yield* sendIngress.commit(
        scope,
        input,
        { key, commandId, messageId, link: threadLinkFor(scope, input.threadId) },
        operation,
      );
    }),
    waitForThread: Effect.fn("OrchestratorMcpService.waitForThread")(function* (scope, input) {
      const { parent, target } = yield* loadScopedThread(scope, input.threadId, []);
      const namedRun = input.runId === input.childProgressForRunId ? input.runId : undefined;
      let delegatedResultForSend:
        | {
            messageId: MessageId;
            origin: NonNullable<ReturnType<typeof delegatedPeerOrigin>>;
          }
        | undefined;
      if (input.remoteTaskSend !== undefined) {
        const origin = delegatedPeerOrigin(scope);
        if (
          origin === undefined ||
          namedRun === undefined ||
          input.untilDelegatedWorkSettled !== true ||
          Option.isNone(dependencySql)
        )
          return yield* failure("capability_denied", "A linked task and named run are required.");
        const receipt = yield* readTaskSendReceipt(
          dependencySql.value,
          scope,
          target.thread,
          namedRun,
          input.remoteTaskSend,
        ).pipe(Effect.mapError(unavailable));
        if (receipt === undefined)
          return yield* failure("request_conflict", "No accepted SEND matches this linked task.");
        delegatedResultForSend = { messageId: receipt.messageId, origin };
      }
      // Older linked peers send 50 s wait slices and treat invalid_request as terminal.
      const timeoutMs =
        scope.client?.linked === true
          ? Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS))
          : yield* validateThreadWaitTimeoutMs(input.timeoutMs);
      const result = yield* threadManagement
        .waitForThread({
          projectId: target.thread.projectId,
          threadId: input.threadId,
          ...(input.observeBlockingQuestions === true ? { observeBlockingQuestions: true } : {}),
          ...(input.questionResumeToken === undefined
            ? {}
            : { questionResumeToken: input.questionResumeToken }),
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          ...(scope.questionCursor !== undefined ? { questionCursor: scope.questionCursor } : {}),
          timeoutMs,
          ...(input.untilDelegatedWorkSettled === true ? { untilDelegatedWorkSettled: true } : {}),
          ...(namedRun === undefined ? {} : { delegatedResultForRunId: namedRun }),
          ...(delegatedResultForSend === undefined ? {} : { delegatedResultForSend }),
          ...(input.untilOutput === true ? { untilOutput: true } : {}),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const status = result.run === null ? "idle" : runOutcome(result.run);
      // A task's first run carries no task id; the child's untagged runs continue that task
      // until it has a result.
      const taskId =
        result.run?.delegatedTaskId ??
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined);
      const timedOutTask =
        result.timedOut && status !== "waiting" && parent !== undefined && taskId !== undefined
          ? (yield* loadTasks(parent.thread.id, [taskId])).find(
              (task) =>
                task.id === taskId &&
                task.origin === "app_owned" &&
                task.threadId === parent.thread.id &&
                task.childThreadId === input.threadId &&
                task.completionDelivery?.state !== "disposed" &&
                (result.run?.delegatedTaskId !== undefined || task.result === null),
            )
          : undefined;
      const ownedTask =
        timedOutTask !== undefined &&
        isQuietFollowup(timedOutTask, target.thread) &&
        !followupWakesParent(
          yield* threadManagement
            .getThreadRecords(input.threadId, ["runs", "messages"], { messageRoles: ["user"] })
            .pipe(Effect.mapError(threadManagementFailure)),
          timedOutTask,
        )
          ? undefined
          : timedOutTask;
      // A child waiting on a question or approval needs an answer, not a wake.
      const childRequests = ownedTask
        ? (yield* threadManagement
            .getThreadRecords(input.threadId, ["runtimeRequests"], {
              runtimeRequestStatuses: ["pending"],
            })
            .pipe(Effect.mapError(threadManagementFailure))).runtimeRequests
        : [];
      let wakesCaller =
        ownedTask !== undefined &&
        !childRequests.some(
          (request) => request.status === "pending" && request.responseCapability.type === "live",
        );
      // A question answered by message blocks the task only once a restart cancelled the run that
      // asked it, which can be a later run than the one this wait names.
      if (
        wakesCaller &&
        ownedTask !== undefined &&
        childRequests.some(
          (request) => request.status === "pending" && request.kind === "user_input",
        )
      ) {
        const child = yield* threadManagement
          .getThreadRecords(
            input.threadId,
            ["runs", "messages", "contextTransfers", "subagents", "providerThreads"],
            {
              messageRoles: ["user"],
              omitSettledSubagents: true,
              providerThreadsWithPendingBackgroundTasksOnly: true,
            },
          )
          .pipe(Effect.mapError(threadManagementFailure));
        const { limitedRunIds } = yield* threadManagement
          .delegatedWaitState(input.threadId, child)
          .pipe(Effect.mapError(threadManagementFailure));
        const { taskResultRun } = delegatedTaskWork(child, ownedTask, limitedRunIds);
        wakesCaller =
          taskResultRun === undefined ||
          !(yield* threadManagement
            .recoveredQuestionPending(input.threadId, taskResultRun, childRequests)
            .pipe(Effect.mapError(threadManagementFailure)));
      }
      const observationRunId = input.childProgressForRunId ?? input.runId ?? result.run?.id;
      // Progress only for a child-progress read; the wait's own wake carries the questions it saw.
      const remoteObservation =
        observationRunId !== undefined &&
        (input.observeBlockingQuestions === true || input.childProgressForRunId !== undefined)
          ? yield* readObservation(
              scope,
              input.threadId,
              observationRunId,
              input.childProgressForRunId !== undefined,
              namedRun === undefined && result.blockingQuestions === undefined
                ? undefined
                : { questions: result.blockingQuestions },
            )
          : undefined;
      const queueHold = yield* readQueuedRunHold(sql, result.run).pipe(
        Effect.mapError(unavailable),
      );
      return {
        ...(remoteObservation === undefined ? {} : { remoteObservation }),
        ...(result.observationChanged === undefined
          ? {}
          : { observationChanged: result.observationChanged }),
        threadId: input.threadId,
        runId: result.run?.id ?? null,
        status,
        ...(result.pendingQuestionRequestIds === undefined
          ? {}
          : { pendingQuestionRequestIds: result.pendingQuestionRequestIds }),
        timedOut: result.timedOut,
        ...(queueHold === undefined ? {} : { queueHold }),
        ...(wakesCaller ? { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : {}),
        ...(result.resultRun === undefined
          ? {}
          : {
              resultRun: {
                runId: result.resultRun.id,
                status: runOutcome(result.resultRun),
                ...(result.resultForRunId === undefined
                  ? {}
                  : { originalRunId: result.resultForRunId }),
                ...(result.acceptedSend === undefined ? {} : { acceptedSend: result.acceptedSend }),
              },
            }),
        ...(result.run?.output === undefined ? {} : { output: result.run.output.value }),
      } satisfies OrchestratorMcpThreadWaitResult;
    }),
    interruptThread: Effect.fn("OrchestratorMcpService.interruptThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread, scope.client);
      const key = yield* requestKey(input.clientRequestId);
      const stoppedBy = callerThread(scope);
      // A peer from before `stop` drops it when decoding, so it interrupts
      // the run instead, as this call did then.
      if (input.stop === true) {
        yield* hostAdmission.cancelHeld({ threadId: input.threadId });
        const commandId = stableCommandId({ scope, requestKey: key, operation: "thread-stop" });
        const reason = agentStopReason(input.reason);
        // The cause goes to the log; the caller learns only that the stop failed.
        const stopFailed = (error: unknown) =>
          Effect.logWarning("orchestrator-mcp.thread-stop-failed", {
            threadId: input.threadId,
            error,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                failure("orchestration_error", `Unable to stop thread ${input.threadId}.`),
              ),
            ),
          );
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        const stopped = yield* Effect.gen(function* () {
          const stopped = yield* threadManagement.dispatch({
            type: "thread.stop",
            commandId,
            threadId: input.threadId,
            // Descendants are stopped below, under the same mode limit, not by the orchestrator.
            stopDelegatedTasks: false,
            reason,
            ...(stoppedBy === undefined ? {} : { stoppedBy }),
          });
          // A retry with the same clientRequestId repeats only the stops that failed.
          // Use the original Stop's acceptance when a retry repeats the fan-out.
          yield* threadManagement.stopDelegatedTasks({
            acceptedStop: true,
            threadId: input.threadId,
            commandId,
            reason,
            stoppedBy,
          });
          return stopped;
        }).pipe(
          Effect.provideService(DispatchModeLimit, { ...limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              refusal === undefined
                ? stopFailed(error)
                : Effect.fail(
                    failure(
                      refusal.mode === "runtime"
                        ? "runtime_mode_escalation_denied"
                        : "interaction_mode_escalation_denied",
                      `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's.`,
                    ),
                  ),
            ),
          ),
        );
        // The run this stop interrupted, from its own events, so a retry
        // reports the same run even if another has started since. Stop also
        // holds queued runs and marks runs it could not interrupt, with no
        // provider turn; neither is the run it interrupted.
        const interrupted = stopped.storedEvents.find(
          ({ event }) =>
            (event.type === "run.updated" && event.payload.status === "interrupted") ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request" &&
              event.payload.providerTurnId !== null),
        )?.event.runId;
        return {
          threadId: input.threadId,
          runId: interrupted ?? null,
          status: interrupted === undefined ? "no_active_run" : "interrupt_requested",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      const interrupt = (followRestart: boolean) =>
        threadManagement.interruptThread({
          projectId: target.thread.projectId,
          commandId: stableCommandId({
            scope,
            requestKey: key,
            // A refused first stop leaves its command id rejected.
            operation: followRestart ? "thread-interrupt-restarted" : "thread-interrupt",
          }),
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          followRestart,
          reason: agentStopReason(input.reason),
          ...(stoppedBy === undefined ? {} : { stoppedBy }),
        });
      const result = yield* interrupt(false).pipe(
        // A run that a restart cut off is stopped where it continues, as its wait follows it.
        Effect.filterOrElse(
          (stopped) => input.runId === undefined || stopped.type !== "already_terminal",
          () => interrupt(true),
        ),
        Effect.mapError((error) =>
          isThreadManagementError(error)
            ? threadManagementFailure(error)
            : failure(
                "orchestration_error",
                `Unable to interrupt thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
        ),
      );
      if (result.type === "no_active_run") {
        return {
          threadId: input.threadId,
          runId: null,
          status: "no_active_run",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      return {
        threadId: input.threadId,
        runId: result.run.id,
        status: result.type === "already_terminal" ? result.run.status : "interrupt_requested",
      } satisfies OrchestratorMcpThreadInterruptResult;
    }),
    forceStopThread: Effect.fn("OrchestratorMcpService.forceStopThread")(function* (scope, input) {
      if (scope.thread !== undefined) {
        return yield* failure("capability_denied", "Force stop requires an external MCP client.");
      }
      const { limits, target } = yield* loadScopedThread(scope, input.threadId, []);
      yield* assertTargetWithinLimits(limits, target.thread, scope.client);
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      return yield* threadManagement
        .forceStopThread({ threadId: input.threadId, runId: input.runId })
        .pipe(
          Effect.provideService(DispatchModeLimit, { ...limits, refused }),
          Effect.catch((error) =>
            Effect.gen(function* () {
              const refusal = yield* Ref.get(refused);
              if (refusal !== undefined) {
                yield* assertTargetWithinLimits(
                  limits,
                  { ...refusal, id: refusal.threadId },
                  scope.client,
                );
              }
              return yield* failure(
                error.reason === "superseded" ? "thread_not_interruptible" : "orchestration_error",
                error.message,
              );
            }),
          ),
        );
    }),
  });
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | ServerConfig.ServerConfig
  // Authenticated remote send receipts digest the forwarded wire arguments.
  | Digest.Digest
  | SecureRandom.SecureRandom
  | Digest.Digest
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ScheduledTaskService.ScheduledTaskService
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
  | RemoteDelegation.RemoteDelegation
> = Layer.effect(OrchestratorMcpService, make);
