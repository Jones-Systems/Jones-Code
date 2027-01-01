import { AccountRoutingEpoch, AccountRoutingProvenance } from "./jones/accountRouting.ts";
import { DISPATCHER_SLOT_VERSION, DispatcherDestinationUnreachable } from "./jones/dispatcher.ts";
import { DestructiveGuardHoldId } from "./jones/destructiveGuardHold.ts";
import { CheckoutOwedReason } from "./jones/checkoutOwed.ts";
import { HistoryProvenance, HistorySource } from "./jones/historyMirror.ts";
import { QueuedRunHold } from "./jones/queuedRunHold.ts";
import { ForwardedThreadAttachments } from "./jones/threadAttachmentForwarding.ts";
import {
  HostStartAdmissionSnapshot,
  HostStartAdmissionStatus,
} from "./jones/hostStartAdmission.ts";
import {
  ThreadResultRequestDescriptor,
  ThreadResultDependencyBinding,
  ThreadResultDependency,
  ThreadResultRequest,
} from "./jones/threadResultDependency.ts";
import {
  DelegatedTaskStopUnconfirmed,
  LinkedMessagePolicy,
  RemoteTaskObservation,
  RemoteTaskSendProof,
} from "./jones/remoteTaskObservation.ts";
import { RemoteAdmissionDigest, RemoteAdmissionStatus } from "./jones/remoteAdmission.ts";
import { SettlementAnswer, SettlementProjectRemaining } from "./jones/settlementOrigins.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  ThreadTimelineAttachment,
  UserResponseRequestCancellation,
} from "./jones/threadTimelineMetadata.ts";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";

import { AuthMcpClientAccess } from "./auth.ts";
import {
  ContextTransferId,
  EnvironmentId,
  ForwardCompatibleOptional,
  GitRefName,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  SecretRef,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import {
  ScheduledTask,
  ScheduledTaskRunStatus,
  ScheduledTaskSchedule,
  ScheduledTaskThreadMode,
  ScheduledTaskUpsertSchedule,
} from "./scheduledTask.ts";
import { ProviderInteractionMode, ProviderRequestKind, RuntimeMode } from "./providerPolicy.ts";
import { PullRequestState } from "./pullRequest.ts";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestKey,
  ThreadPullRequestLinkSource,
} from "./threadPullRequest.ts";
import { secretRequestPageUrl } from "./secretRequest.ts";
import { hasOnlyPairedSurrogates } from "./threadMetadataMcp.ts";
import { LastThreadTitleRegeneration, ThreadTitleRegeneration } from "./threadTitle.ts";
import {
  ThreadGroup,
  OrchestrationV2Actor,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderGoal,
  OrchestrationV2CreationSource,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2FileOperation,
  OrchestrationV2LinkedSender,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItemStatus,
  type OrchestrationV2ThreadHandoff,
  isProviderNativeSubagentThread,
} from "./orchestrationV2.ts";
import {
  ProviderOptionSelection,
  ProviderOptionSelections,
  ProviderOptionSelectionValue,
} from "./model.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { DelegatedTaskWorkspaceFields } from "./jones/delegatedTaskWorkspace.ts";
import { DelegatedTaskSupervisionFields } from "./jones/delegatedTaskSupervision.ts";
import { DelegatedTaskNativeSession } from "./jones/delegatedTaskNativeSession.ts";
import { ScheduledTaskDiagnosticsFields } from "./jones/scheduledTaskDiagnostics.ts";
import {
  ScheduledTaskGateFeatureFields,
  ScheduledTaskGateInputFields,
  ScheduledTaskGateSummaryFields,
} from "./jones/scheduledTaskGate.ts";
import { DelegatedTaskLivenessFields } from "./jones/delegatedTaskLiveness.ts";
import {
  ThreadContentEvidence,
  ThreadContentEvidenceCapability,
  ThreadContentEvidenceRequest,
  isThreadContentEvidenceSelection,
} from "./jones/threadContentEvidence.ts";

const OrchestratorMcpPrompt = TrimmedNonEmptyString.check(Schema.isMaxLength(120_000));
export const ORCHESTRATOR_MCP_TITLE_MAX_LENGTH = 512;
const OrchestratorMcpTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ORCHESTRATOR_MCP_TITLE_MAX_LENGTH),
);
export const OrchestratorMcpClientRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(256))
  .check(
    Schema.makeFilter((value) =>
      hasOnlyPairedSurrogates(value)
        ? true
        : "clientRequestId must contain valid paired Unicode surrogates.",
    ),
  )
  .annotate({ description: "Reuse it to retry the same call. A new call gets a new key." });

// OpenCode 1.15 serializes nested MCP union objects as JSON strings; decode that form at the boundary.
const OrchestratorMcpScheduleFromJsonString = Schema.fromJsonString(
  ScheduledTaskUpsertSchedule,
).annotate({
  description: "JSON-text schedule. Prefer the object form.",
});

const OrchestratorMcpSchedule = Schema.Union([
  ScheduledTaskUpsertSchedule,
  OrchestratorMcpScheduleFromJsonString,
]).annotate({
  description:
    "Trigger: {type:'interval',everyMs}, {type:'fixed_time',timeOfDay,weekdays?}, {type:'once',runAt}, or {type:'webhook'}.",
});

const OrchestratorMcpTargetOptionsFromRecord = Schema.Record(
  Schema.String,
  ProviderOptionSelectionValue,
).pipe(
  Schema.decodeTo(
    Schema.Array(ProviderOptionSelection),
    SchemaTransformation.transformEffect({
      decode: (record) =>
        Effect.succeed(Object.entries(record).map(([id, value]) => ({ id, value }))),
      encode: (selections: ReadonlyArray<ProviderOptionSelection>) =>
        Effect.succeed(
          Object.fromEntries(selections.map((selection) => [selection.id, selection.value])),
        ),
    }),
  ),
);

export const OrchestratorMcpTargetOptions = Schema.Union([
  Schema.Array(ProviderOptionSelection),
  OrchestratorMcpTargetOptionsFromRecord,
]);
export type OrchestratorMcpTargetOptions = typeof OrchestratorMcpTargetOptions.Type;

const OrchestratorMcpModelSelectionJsonSchema = Schema.toJsonSchemaDocument(
  Schema.Struct({
    instanceId: Schema.String,
    model: Schema.String,
    options: Schema.optional(Schema.NullOr(ProviderOptionSelections)),
  }),
).schema;

// Advertise the canonical shape, but decode with ModelSelection so legacy `provider` calls still work.
export const OrchestratorMcpModelSelection = Schema.Any.check(
  Schema.makeFilter(() => true, { toJsonSchema: () => OrchestratorMcpModelSelectionJsonSchema }),
).pipe(Schema.decodeTo(ModelSelection, SchemaTransformation.passthrough({ strict: false })));

export const OrchestratorMcpTarget = Schema.Struct({
  providerInstanceId: Schema.optional(
    ProviderInstanceId.annotate({
      description: "Provider instance id from `orchestrator_capabilities`.",
    }),
  ),
  driverKind: Schema.optional(
    ProviderDriverKind.annotate({
      description:
        "Without an instance ID: Codex or Claude plus model uses local account routing. Linked tasks resolve the driver on the destination.",
    }),
  ),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(
    OrchestratorMcpTargetOptions.annotate({
      description:
        "Ids vary by provider; see `orchestrator_capabilities`. Given values override inherited. [] or {} clears.",
    }),
  ),
  environmentId: Schema.optional(
    EnvironmentId.annotate({
      description:
        "Linked environment to run in. Provider and model default to yours; others come from `orchestrator_capabilities` with this `environmentId`.",
    }),
  ),
  projectId: Schema.optional(
    ProjectId.annotate({
      description:
        "With `environmentId`: its project to run in. Default: the one with this project's repository.",
    }),
  ),
});
export type OrchestratorMcpTarget = typeof OrchestratorMcpTarget.Type;

export const OrchestratorMcpRuntimeMode = Schema.Union([Schema.Literal("inherit"), RuntimeMode]);
export type OrchestratorMcpRuntimeMode = typeof OrchestratorMcpRuntimeMode.Type;

export const OrchestratorMcpInteractionMode = Schema.Union([
  Schema.Literal("inherit"),
  ProviderInteractionMode,
]);
export type OrchestratorMcpInteractionMode = typeof OrchestratorMcpInteractionMode.Type;

export const OrchestratorMcpTaskRole = Schema.Literals([
  "implementation",
  "research",
  "review",
  "design",
  "test",
  "general",
]);
export type OrchestratorMcpTaskRole = typeof OrchestratorMcpTaskRole.Type;

export const OrchestratorMcpDelegatedTaskStatus = Schema.Literals([
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type OrchestratorMcpDelegatedTaskStatus = typeof OrchestratorMcpDelegatedTaskStatus.Type;

export const OrchestratorMcpTerminalDelegatedTaskStatus = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type OrchestratorMcpTerminalDelegatedTaskStatus =
  typeof OrchestratorMcpTerminalDelegatedTaskStatus.Type;

export const OrchestratorMcpDelegateTaskInput = Schema.Struct({
  task: OrchestratorMcpPrompt,
  // Some providers send the whole target object as JSON text.
  target: Schema.optional(
    Schema.Union([OrchestratorMcpTarget, Schema.fromJsonString(OrchestratorMcpTarget)]),
  ),
  title: Schema.optional(OrchestratorMcpTitle),
  role: Schema.optional(OrchestratorMcpTaskRole),
  isolation: Schema.optional(
    Schema.Literals(["shared", "worktree"]).annotate({
      description:
        "'shared' (default): parent checkout. 'worktree': new prepared checkout from the parent commit, for a separate checkout or PR per child. Uncommitted edits stay out. Not with workspaceStrategy.",
    }),
  ),
  ...DelegatedTaskWorkspaceFields,
  mode: Schema.optional(
    Schema.Literals(["async", "wait"]).annotate({
      description:
        "Default 'async'. 'wait' only if this turn needs the result. A question or approval ends the wait.",
    }),
  ),
  timeoutMs: Schema.optional(Schema.Finite).annotate({
    description: "Mode 'wait' only. At most 45 s. A timeout does not cancel the child.",
  }),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  runtimeMode: Schema.optional(
    OrchestratorMcpRuntimeMode.annotate({
      description:
        "Omit to inherit yours. Narrower modes pause the child for human approval and need supervisionRequestedByUser. Above yours is rejected.",
    }),
  ),
  interactionMode: Schema.optional(
    OrchestratorMcpInteractionMode.annotate({
      description: "Omit to inherit yours. plan from default needs supervisionRequestedByUser.",
    }),
  ),
  ...DelegatedTaskSupervisionFields,
});
export type OrchestratorMcpDelegateTaskInput = typeof OrchestratorMcpDelegateTaskInput.Type;

/** Why `t3_thread_send` refused a thread whose turn waits on these live questions. */
export const orchestratorMcpQuestionBlocksSend = (
  threadId: string,
  requestIds: ReadonlyArray<string>,
): string =>
  `Nothing was sent: thread ${threadId} is waiting on a question, and a message cannot reach it. Read the question with t3_pending_request action read, threadId ${threadId}, and requestId ${requestIds.join(" or ")}. Answer it with action respond only when the answer follows from the user's instructions; otherwise ask the user. Never guess an answer.`;

/** Why `t3_thread_send` refused a subagent its provider runs. Nothing was sent or claimed. */
export const orchestratorMcpReadOnlySubagentSend = (input: {
  readonly threadId: string;
  readonly parentThreadId: string | null;
  readonly callerIsParent: boolean;
}): string => {
  const next = input.callerIsParent
    ? " It is your own subagent: use your provider's subagent tool if it can still reach it."
    : input.parentThreadId === null
      ? ""
      : ` To change its work, message its parent thread ${input.parentThreadId}.`;
  return `Nothing was sent: thread ${input.threadId} is a subagent its provider runs, so it is read-only. Do not send to it again. t3_thread_read shows its work.${next}`;
};

const OrchestratorMcpThreadReadOnly = Schema.optional(Schema.Literal(true)).annotate({
  description:
    "A subagent its provider runs. Read it, but t3_thread_send refuses it; to change its work, message its parent thread. Absent when the thread takes messages.",
});

/** `readOnly` for a list or read result: set only on provider-run subagents. */
export const orchestratorMcpThreadReadOnly = (
  thread: Parameters<typeof isProviderNativeSubagentThread>[0],
): { readonly readOnly?: true } =>
  isProviderNativeSubagentThread(thread) ? { readOnly: true } : {};

const OrchestratorMcpThreadMovedTo = Schema.optional(
  Schema.Struct({ environmentId: EnvironmentId, label: Schema.String, threadId: ThreadId }),
).annotate({
  description:
    "This thread moved to a linked environment and continues there as `threadId`. This is the old copy: its status and settled state are out of date.",
});

/** `movedTo` for a list or read result: set only on the copy a finished move left behind. */
export const orchestratorMcpThreadMovedTo = ({
  handoff,
}: {
  readonly handoff?: OrchestrationV2ThreadHandoff | null | undefined;
}): { readonly movedTo?: typeof OrchestratorMcpThreadMovedTo.Type } =>
  handoff?.state === "departed"
    ? {
        movedTo: {
          environmentId: handoff.environmentId,
          label: handoff.label,
          threadId: handoff.threadId,
        },
      }
    : {};

// Set only on results for still-running tasks whose completion will wake the parent.
export const ORCHESTRATOR_MCP_RUNNING_TASK_NEXT =
  "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.";
// A string, not a literal: linked environments on other versions send their own wording.
const OrchestratorMcpRunningTaskNext = Schema.String;

// Optional: linked environments on older versions omit it.
const OrchestratorMcpExecutedModel = Schema.NullOr(Schema.String).annotate({
  description:
    "Model the provider reported running, or null when unavailable. Can differ from the requested `model`.",
});

const remoteWaitRequest = {
  environmentId: EnvironmentId,
  threadId: ThreadId,
  runId: RunId,
  requestId: RuntimeRequestId,
};

export const OrchestratorMcpRemoteWaitReason = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("admission"), environmentId: EnvironmentId }),
  Schema.Struct({ kind: Schema.Literal("reconciliation"), environmentId: EnvironmentId }),
  Schema.Struct({ kind: Schema.Literal("user_question"), ...remoteWaitRequest }),
  Schema.Struct({
    kind: Schema.Literal("permission_approval"),
    ...remoteWaitRequest,
    action: Schema.Literal("receiving_owner_must_approve"),
  }),
]);
export type OrchestratorMcpRemoteWaitReason = typeof OrchestratorMcpRemoteWaitReason.Type;

export const OrchestratorMcpDelegateTaskResult = Schema.Struct({
  routingStale: Schema.optionalKey(Schema.Boolean),
  accountRoutingProvenance: Schema.optionalKey(AccountRoutingProvenance),
  ...DelegatedTaskLivenessFields,
  nativeSession: Schema.optional(DelegatedTaskNativeSession),
  remoteObservation: Schema.optional(RemoteTaskObservation),
  hostAdmission: Schema.optional(HostStartAdmissionStatus),
  waitReason: Schema.optionalKey(OrchestratorMcpRemoteWaitReason),
  /** The task ended here, but its Stop in the linked environment is still owed. */
  unconfirmedStop: Schema.optionalKey(DelegatedTaskStopUnconfirmed),
  taskId: NodeId,
  /** Null for a task that runs in a linked environment; see `remoteChild`. */
  childThreadId: Schema.NullOr(ThreadId),
  /** The linked environment and thread a remote task runs as. */
  remoteChild: Schema.optional(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, label: Schema.String }),
  ),
  link: Schema.optional(Schema.String),
  childRunId: Schema.NullOr(RunId),
  childNodeId: NodeId,
  status: OrchestratorMcpDelegatedTaskStatus.annotate({
    description:
      "starting means the child's provider has not started its turn yet, so no work has begun.",
  }),
  workState: Schema.Literals(["working", "waiting_for_children", "result_available"]),
  hasPendingChildRuns: Schema.Boolean,
  latestTerminalRunId: Schema.NullOr(RunId),
  latestTerminalStatus: Schema.NullOr(OrchestratorMcpTerminalDelegatedTaskStatus),
  latestTerminalSummary: Schema.NullOr(Schema.String),
  latestTerminalResultContextTransferId: Schema.NullOr(ContextTransferId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.NullOr(Schema.String),
  executedModel: Schema.optional(OrchestratorMcpExecutedModel),
  options: Schema.optional(Schema.Array(ProviderOptionSelection)),
  summary: Schema.NullOr(Schema.String),
  resultContextTransferId: Schema.NullOr(ContextTransferId),
  hasPendingQuestion: Schema.Boolean.annotate({
    description:
      "A question blocks the child and ends a wait. Answer via `t3_pending_request` on `childThreadId`, or the user does.",
  }),
  pendingApproval: Schema.NullOr(
    Schema.Struct({ requestId: RuntimeRequestId, kind: ProviderRequestKind, runId: RunId }),
  ).annotate({
    description: "Oldest pending approval, or null. Ends a wait. Grants no approval rights.",
  }),
  waitTimedOut: Schema.Boolean.annotate({
    description: "True only on the timed-out wait call. The child keeps running.",
  }),
  next: Schema.optional(OrchestratorMcpRunningTaskNext),
});
export type OrchestratorMcpDelegateTaskResult = typeof OrchestratorMcpDelegateTaskResult.Type;

export const OrchestratorMcpTaskStatusInput = Schema.Struct({
  taskId: NodeId,
});
export type OrchestratorMcpTaskStatusInput = typeof OrchestratorMcpTaskStatusInput.Type;

export const OrchestratorMcpDelegateTaskLookupInput = Schema.Struct({
  clientRequestId: OrchestratorMcpClientRequestId,
  environmentId: EnvironmentId,
});
export type OrchestratorMcpDelegateTaskLookupInput =
  typeof OrchestratorMcpDelegateTaskLookupInput.Type;

export const OrchestratorMcpDelegateTaskLookupResult = Schema.Struct({
  outcome: Schema.Literals(["confirmed", "known_no_effect", "unknown"]),
  localTask: Schema.NullOr(
    Schema.Struct({
      taskId: NodeId,
      terminalStatus: Schema.NullOr(OrchestratorMcpTerminalDelegatedTaskStatus),
    }),
  ),
  receiverThreadId: Schema.NullOr(ThreadId),
  receiverRunId: Schema.NullOr(RunId),
  stopDuty: Schema.Literals(["owed", "none", "unknown"]),
  /** False while no launch is saved for this request. A launch is always saved before it is sent. */
  launchSaved: Schema.optional(Schema.Boolean),
});
export type OrchestratorMcpDelegateTaskLookupResult =
  typeof OrchestratorMcpDelegateTaskLookupResult.Type;

export const OrchestratorMcpTaskCancelInput = Schema.Struct({
  taskId: NodeId,
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpTaskCancelInput = typeof OrchestratorMcpTaskCancelInput.Type;

export const OrchestratorMcpTaskCancelResult = Schema.Struct({
  taskId: NodeId,
  status: Schema.Literals(["cancel_requested", "completed", "failed", "cancelled", "interrupted"]),
});
export type OrchestratorMcpTaskCancelResult = typeof OrchestratorMcpTaskCancelResult.Type;

export const OrchestratorMcpCreateThreadRequest = Schema.Struct({
  prompt: Schema.optional(OrchestratorMcpPrompt),
  title: Schema.optional(OrchestratorMcpTitle),
  target: Schema.optional(OrchestratorMcpTarget),
  runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
});
export type OrchestratorMcpCreateThreadRequest = typeof OrchestratorMcpCreateThreadRequest.Type;

export const OrchestratorMcpCreateThreadsInput = Schema.Struct({
  threads: Schema.Array(OrchestratorMcpCreateThreadRequest).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(20),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpCreateThreadsInput = typeof OrchestratorMcpCreateThreadsInput.Type;

export const OrchestratorMcpCreatedThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  Schema.Literal("preparing"),
  OrchestratorMcpDelegatedTaskStatus,
  Schema.Literal("rolled_back"),
]);
export type OrchestratorMcpCreatedThreadStatus = typeof OrchestratorMcpCreatedThreadStatus.Type;

export const OrchestratorMcpCreatedThread = Schema.Struct({
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  runId: Schema.NullOr(RunId),
  status: OrchestratorMcpCreatedThreadStatus,
  title: Schema.String,
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
});
export type OrchestratorMcpCreatedThread = typeof OrchestratorMcpCreatedThread.Type;

export const OrchestratorMcpCreateThreadsResult = Schema.Struct({
  threads: Schema.Array(OrchestratorMcpCreatedThread),
});
export type OrchestratorMcpCreateThreadsResult = typeof OrchestratorMcpCreateThreadsResult.Type;

export const OrchestratorMcpThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  OrchestrationV2RunStatus,
]);
export type OrchestratorMcpThreadStatus = typeof OrchestratorMcpThreadStatus.Type;

const OrchestratorMcpProjectTarget = Schema.optional(
  ProjectId.annotate({
    description: "Project to use. Default: your thread's project. Required outside a thread.",
  }),
);

/**
 * A linked environment to act in instead of this one. The tools that take it
 * forward the call there, where the link's access and the caller's own modes
 * both apply.
 */
export const OrchestratorMcpEnvironmentTarget = Schema.optional(
  EnvironmentId.annotate({
    description:
      "Linked environment to act in. Omit for this one. Ids are then that environment's.",
  }),
);

// Codex hides `minimum` and `maximum` from the model, so a value above the maximum clamps on
// decode instead of failing the call; pagination returns the rest. Values below 1 still fail:
// 0 asks for nothing, and answering it with one item would be a different request.
export const clampedPositiveInt = (maximum: number) =>
  PositiveInt.pipe(
    Schema.decodeTo(
      PositiveInt.check(Schema.isLessThanOrEqualTo(maximum)),
      SchemaTransformation.transform({
        decode: (value) => Math.min(value, maximum),
        encode: (value) => value,
      }),
    ),
  );

/** Linked reads only: live first, falling back to a read-only mirror when the peer is offline. */
export const OrchestratorMcpHistorySource = Schema.optional(
  HistorySource.annotate({
    description: "Linked reads: auto (default) falls back to a read-only mirror when offline.",
  }),
);

export const OrchestratorMcpThreadListInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: OrchestratorMcpProjectTarget,
  allProjects: Schema.optional(Schema.Boolean),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  statuses: Schema.optional(
    Schema.Array(OrchestratorMcpThreadStatus).check(Schema.isMaxLength(10)),
  ),
  titleContains: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  settled: Schema.optional(Schema.Boolean),
  snoozed: Schema.optional(Schema.Boolean),
  includeSubagents: Schema.optional(Schema.Boolean),
  excludeLocalSubagents: Schema.optional(Schema.Boolean).annotate({
    description:
      "Skip local subagent threads while keeping tasks delegated from linked environments.",
  }),
  archived: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)),
  historySource: OrchestratorMcpHistorySource,
});
export type OrchestratorMcpThreadListInput = typeof OrchestratorMcpThreadListInput.Type;

export const OrchestratorMcpThreadActivityObservation = Schema.Struct({
  foreground: Schema.NullOr(
    Schema.Literals(["working", "waiting_approval", "waiting_input", "waiting_plan"]),
  ),
  background: Schema.NullOr(Schema.Literals(["working", "monitoring"])),
  backgroundStatus: Schema.Literals(["known", "unknown"]),
  reason: Schema.optional(Schema.String),
});
/** state is null until the host is read. */
export const OrchestratorMcpThreadPullRequest = Schema.Struct({
  ...ThreadPullRequestKey.fields,
  url: TrimmedNonEmptyString,
  source: ThreadPullRequestLinkSource,
  state: Schema.NullOr(PullRequestState),
  watching: Schema.Boolean,
  watchStartedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestratorMcpThreadPullRequest = typeof OrchestratorMcpThreadPullRequest.Type;

const OrchestratorMcpThreadBackgroundWorkFields = {
  pendingBackgroundTasks: Schema.optional(
    Schema.Array(OrchestrationV2PendingBackgroundTask),
  ).annotate({
    description:
      "Authoritative shell background work. Absent means unknown; list rosters are capped at 20.",
  }),
  backgroundHoldsCompletion: Schema.optional(Schema.Boolean).annotate({
    description:
      "Whether the full background roster holds completion, including omitted tasks. Absent means unknown.",
  }),
  pendingBackgroundTasksTruncated: Schema.optional(Schema.Boolean).annotate({
    description: "Whether the returned background roster omits tasks. Absent means unknown.",
  }),
};
/** Background work still open on the thread, as its provider reported it. */
export const OrchestratorMcpThreadBackgroundTask = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  /** The run that started this task, when known. It can precede the latest run. */
  runId: Schema.optional(RunId),
  kind: Schema.Literals(["subagent", "command", "monitor", "background_task"]),
  description: Schema.optional(TrimmedNonEmptyString),
  /** The agent waits on this command or monitor. Other kinds always hold the thread. */
  awaited: Schema.optional(Schema.Literal(true)),
  /** Ends only after a person acts outside the thread, such as a sign-in. No pending request shows it. */
  needsUserAction: Schema.optional(Schema.Literal(true)),
  childThreadId: Schema.optional(ThreadId),
});
export type OrchestratorMcpThreadBackgroundTask = typeof OrchestratorMcpThreadBackgroundTask.Type;

export const OrchestratorMcpThreadListItem = Schema.Struct({
  ...OrchestratorMcpThreadBackgroundWorkFields,
  waitingOn: Schema.optional(Schema.Array(ThreadResultDependency)),
  goal: Schema.optional(Schema.NullOr(OrchestrationV2ProviderGoal)),
  goalSource: Schema.optional(Schema.Literal("provider_projection")),
  activityObservation: Schema.optional(OrchestratorMcpThreadActivityObservation),
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  link: Schema.optional(Schema.String),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  status: OrchestratorMcpThreadStatus,
  latestRunId: Schema.NullOr(RunId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  threadMessagesBlocked: Schema.optional(Schema.Boolean),
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  /** Up to 5 open linked pull requests, watched first; list_thread_pull_requests pages all of them. */
  pullRequests: Schema.optional(Schema.Array(OrchestratorMcpThreadPullRequest)),
  pullRequestCount: Schema.optional(NonNegativeInt),
  openPullRequestCount: Schema.optional(NonNegativeInt),
  settled: Schema.Boolean,
  settledAt: Schema.NullOr(IsoDateTime),
  snoozed: Schema.Boolean,
  snoozedUntil: Schema.NullOr(IsoDateTime),
  /** Absent from linked environments that predate it. */
  pinned: Schema.optional(Schema.Boolean),
  group: Schema.optional(ThreadGroup),
  /** Absent from linked environments that predate it. */
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  /** A question or approval waits on an answer. Absent from linked environments that predate it. */
  waitingForInput: Schema.optional(Schema.Boolean),
  /**
   * Jones: the thread still owes its checkout, so cleanup must keep it; reasons say why. Absent from
   * linked environments that predate it, which callers must treat as unknown, not as free.
   */
  checkoutOwed: Schema.optional(Schema.Boolean),
  checkoutOwedReasons: Schema.optional(Schema.Array(CheckoutOwedReason)),
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  readOnly: OrchestratorMcpThreadReadOnly,
  movedTo: OrchestratorMcpThreadMovedTo,
  /** The linked environment's thread that delegated this one; absent otherwise. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  /** Set on archived threads only. */
  archivedAt: Schema.optional(IsoDateTime),
  itemCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadListItem = typeof OrchestratorMcpThreadListItem.Type;

/**
 * A listed thread. Clients outside a thread (the CLI, linked environments on other versions) get
 * every `OrchestratorMcpThreadListItem` field. An agent's rows leave out most unset and default ones,
 * a `projectId` the list already names, and `latestRunId`, which `t3_thread_read` returns. They
 * always have `settledAt` and `snoozedUntil`, null when it is neither, so not the matching booleans.
 */
export const OrchestratorMcpThreadListRow = OrchestratorMcpThreadListItem.mapFields(
  Struct.mapPick(
    [
      "projectId",
      "latestRunId",
      "interactionMode",
      "linkedPullRequest",
      "settled",
      "snoozed",
      "parentThreadId",
      "relationshipToParent",
    ],
    Schema.optional,
  ),
);
export type OrchestratorMcpThreadListRow = typeof OrchestratorMcpThreadListRow.Type;

export const OrchestratorMcpThreadListResult = Schema.Struct({
  /** null with `allProjects`. */
  projectId: Schema.NullOr(ProjectId),
  currentThreadId: Schema.NullOr(ThreadId),
  threads: Schema.Array(OrchestratorMcpThreadListRow),
  nextCursor: Schema.NullOr(NonNegativeInt),
  total: NonNegativeInt,
  historyProvenance: Schema.optional(HistoryProvenance),
});
export type OrchestratorMcpThreadListResult = typeof OrchestratorMcpThreadListResult.Type;

const OrchestratorMcpThreadReadFields = Schema.Struct({
  contentEvidence: Schema.optional(ThreadContentEvidenceRequest),
  childProgressForRunId: Schema.optional(RunId),
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId.annotate({
    description: "Thread id (last segment of `t3-thread://v2/<envId>/<threadId>`).",
  }),
  itemId: Schema.optional(TurnItemId),
  textOffset: Schema.optional(NonNegativeInt),
  view: Schema.optional(Schema.Literals(["messages", "activity"])),
  afterPosition: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))),
  beforePosition: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)).annotate({ description: "Max 100." }),
  runLimit: Schema.optional(clampedPositiveInt(50)).annotate({ description: "Max 50." }),
  maxCharsPerItem: Schema.optional(clampedPositiveInt(50_000)).annotate({
    description: "Max 20000 ordinarily; 50000 with negotiated Jones content evidence.",
  }),
  historySource: OrchestratorMcpHistorySource,
}).check(Schema.makeFilter(isThreadContentEvidenceSelection));
// The ordinary 20000 cap applies after wire decoding; the decoded side keeps branded ids.
export const OrchestratorMcpThreadReadInput = OrchestratorMcpThreadReadFields.pipe(
  Schema.decodeTo(
    Schema.toType(OrchestratorMcpThreadReadFields),
    SchemaTransformation.transform({
      decode: (input) =>
        input.maxCharsPerItem === undefined || input.contentEvidence !== undefined
          ? input
          : { ...input, maxCharsPerItem: Math.min(input.maxCharsPerItem, 20_000) },
      encode: (input) => input,
    }),
  ),
);
export type OrchestratorMcpThreadReadInput = typeof OrchestratorMcpThreadReadInput.Type;

export const OrchestratorMcpThreadDetail = Schema.Struct({
  ...OrchestratorMcpThreadBackgroundWorkFields,
  waitingOn: Schema.optional(Schema.Array(ThreadResultDependency)),
  owedRequests: Schema.optional(Schema.Array(ThreadResultRequest)),
  goal: Schema.optional(Schema.NullOr(OrchestrationV2ProviderGoal)),
  goalSource: Schema.optional(Schema.Literal("provider_projection")),
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  link: Schema.optional(Schema.String),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  status: OrchestratorMcpThreadStatus,
  latestRunId: Schema.NullOr(RunId),
  lastErrorClass: OrchestrationV2ThreadShell.fields.lastErrorClass,
  /** The latest run's failure code. Only for clients outside a thread, and missing from older peers. */
  lastErrorCode: OrchestrationV2ThreadShell.fields.lastErrorCode,
  usageLimitResetAt: OrchestrationV2ThreadShell.fields.usageLimitResetAt,
  activeRunId: Schema.NullOr(RunId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  threadMessagesBlocked: Schema.optional(Schema.Boolean),
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  /** Up to 5 open linked pull requests, watched first, on the first page only; list_thread_pull_requests pages all of them. */
  pullRequests: Schema.optional(Schema.Array(OrchestratorMcpThreadPullRequest)),
  pullRequestCount: Schema.optional(NonNegativeInt),
  openPullRequestCount: Schema.optional(NonNegativeInt),
  titleRegeneration: Schema.NullOr(ThreadTitleRegeneration),
  lastTitleRegeneration: Schema.optional(Schema.NullOr(LastThreadTitleRegeneration)),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  readOnly: OrchestratorMcpThreadReadOnly,
  movedTo: OrchestratorMcpThreadMovedTo,
  /** The linked environment's thread that delegated this one; absent otherwise. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  runCount: NonNegativeInt,
  itemCount: NonNegativeInt,
  pendingRequestCount: NonNegativeInt,
  /** Destructive batch approvals are separate from runtime requests. */
  pendingGuardHoldCount: Schema.optional(NonNegativeInt),
  pendingGuardHoldIds: Schema.optional(Schema.Array(DestructiveGuardHoldId)),
  /** Live questions the active turn waits on; answer them with `t3_pending_request`. Absent when none. */
  pendingQuestionRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  archived: Schema.Boolean,
  settled: Schema.Boolean,
  settledAt: Schema.NullOr(IsoDateTime),
  snoozed: Schema.Boolean,
  snoozedUntil: Schema.NullOr(IsoDateTime),
  /** Absent from linked environments that predate it. */
  pinned: Schema.optional(Schema.Boolean),
  group: Schema.optional(ThreadGroup),
  /** Absent from linked environments that predate it. */
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  /** Absent from linked environments that predate it. */
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadDetail = typeof OrchestratorMcpThreadDetail.Type;

export const OrchestratorMcpThreadRun = Schema.Struct({
  runId: RunId,
  ordinal: PositiveInt,
  status: OrchestrationV2RunStatus,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  executedModel: Schema.optional(OrchestratorMcpExecutedModel),
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestratorMcpThreadRun = typeof OrchestratorMcpThreadRun.Type;

export const OrchestratorMcpThreadTimelineItem = Schema.Struct({
  contentEvidence: Schema.optional(ThreadContentEvidence),
  attachments: Schema.optional(Schema.Array(ThreadTimelineAttachment)),
  attachmentsTruncated: Schema.optional(Schema.Literal(true)).annotate({
    description: "The attachments array is a prefix because of the response size limit.",
  }),
  cancellation: Schema.optional(UserResponseRequestCancellation).annotate({
    description: "How a clarification was cancelled. Use the activity view to see request cards.",
  }),
  position: NonNegativeInt,
  visibility: Schema.Literals(["local", "inherited", "synthetic"]),
  sourceThreadId: ThreadId,
  itemId: TurnItemId,
  subagentId: Schema.optional(NodeId),
  runId: Schema.NullOr(RunId),
  messageId: Schema.NullOr(MessageId),
  createdBy: Schema.NullOr(OrchestrationV2Actor),
  creationSource: Schema.NullOr(OrchestrationV2CreationSource),
  senderThreadId: Schema.optional(ThreadId),
  type: Schema.String,
  fileOperation: Schema.optional(OrchestrationV2FileOperation),
  status: OrchestrationV2TurnItemStatus,
  title: Schema.NullOr(Schema.String),
  /** A provider description appears on the first text page only. */
  commandDescription: Schema.optional(Schema.String),
  commandDescriptionTruncated: Schema.optional(Schema.Literal(true)),
  text: Schema.NullOr(Schema.String),
  /** Redacted command fragments covered by this text page, without the prompt or separator. */
  commandInput: Schema.optional(Schema.String),
  commandOutput: Schema.optional(Schema.String),
  textTruncated: Schema.Boolean,
  nextTextOffset: Schema.optional(Schema.NullOr(NonNegativeInt)),
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadTimelineItem = typeof OrchestratorMcpThreadTimelineItem.Type;

export const OrchestratorMcpThreadReadResult = Schema.Struct({
  routingStale: Schema.optionalKey(Schema.Boolean),
  accountRoutingProvenance: Schema.optionalKey(AccountRoutingProvenance),
  remoteMessagePolicy: Schema.optional(LinkedMessagePolicy),
  remoteObservation: Schema.optional(RemoteTaskObservation),
  hostAdmission: Schema.optional(HostStartAdmissionStatus),
  thread: OrchestratorMcpThreadDetail,
  recentRuns: Schema.Array(OrchestratorMcpThreadRun),
  items: Schema.Array(OrchestratorMcpThreadTimelineItem),
  nextPosition: Schema.NullOr(NonNegativeInt),
  hasMore: Schema.Boolean,
  /** null when nothing is older than the page. Missing from peers that only read forward. */
  earlierPosition: Schema.optional(Schema.NullOr(NonNegativeInt)),
  /** How to read the rest of cut-off items; present only when an item has `textTruncated`. */
  note: Schema.optional(Schema.String),
  historyProvenance: Schema.optional(HistoryProvenance),
});
export type OrchestratorMcpThreadReadResult = typeof OrchestratorMcpThreadReadResult.Type;

/** A read item. An agent's leave out unset and default fields, and `text` that the command fields repeat. */
export const OrchestratorMcpThreadReadItem = OrchestratorMcpThreadTimelineItem.mapFields(
  Struct.mapPick(
    [
      "visibility",
      "sourceThreadId",
      "messageId",
      "createdBy",
      "creationSource",
      "status",
      "title",
      "text",
      "textTruncated",
    ],
    Schema.optional,
  ),
);
export type OrchestratorMcpThreadReadItem = typeof OrchestratorMcpThreadReadItem.Type;

/**
 * What `t3_thread_read` returns. Clients outside a thread (the CLI, linked environments on other
 * versions) get every `OrchestratorMcpThreadReadResult` field. An agent's items are short, and its
 * later pages only identify the thread.
 */
export const OrchestratorMcpThreadReadPage = Schema.Struct({
  ...OrchestratorMcpThreadReadResult.fields,
  thread: Schema.Struct({
    ...Struct.map(OrchestratorMcpThreadDetail.fields, Schema.optional),
    ...Struct.pick(OrchestratorMcpThreadDetail.fields, ["threadId", "title", "link"]),
  }),
  items: Schema.Array(OrchestratorMcpThreadReadItem),
});
export type OrchestratorMcpThreadReadPage = typeof OrchestratorMcpThreadReadPage.Type;

export const OrchestratorMcpThreadSendInput = Schema.Struct({
  /** Compare the target incarnation under its command lock before SEND; unsupported fences fail closed. */
  expectedThreadCreatedAt: Schema.optional(IsoDateTime),
  awaitResult: Schema.optional(Schema.Boolean),
  forwardedAttachments: Schema.optionalKey(ForwardedThreadAttachments),
  resultRequest: Schema.optional(ThreadResultRequestDescriptor),
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  message: OrchestratorMcpPrompt,
  mode: Schema.optional(Schema.Literals(["auto", "queue", "separate_turn", "steer", "restart"])),
  freshContext: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Start a new provider session without the thread's earlier context, like /clear. Never steers.",
    }),
  ),
  outputSchema: Schema.optional(
    Schema.Record(Schema.String, Schema.Json).annotate({
      description:
        "JSON Schema for a result the turn must return as data, read back as `output` from `t3_thread_wait`. Never steers.",
    }),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpThreadSendInput = typeof OrchestratorMcpThreadSendInput.Type;

/**
 * `next` for a `queue` send. Agents repeat the mode of their earlier sends, so the result is where
 * one that queued an urgent message can still deliver it, and where the habit is broken.
 */
export const orchestratorMcpQueueSendNext = (
  delivery: string,
  promote: {
    readonly environmentId?: string;
    readonly threadId: string;
    readonly queuedRunId: string;
  },
) =>
  delivery === "queued"
    ? `Not delivered yet: the thread is mid-turn and will finish that turn without seeing this. If the turn is waiting for it, or it changes or informs what the turn is doing (a go-ahead, a release, an answer, a contract, a correction), call \`t3_queue\` with ${JSON.stringify({ action: "promote_to_steer", ...promote })} now. Leave it queued only if it is separate, later work. Omit \`mode\` on your next message, so a running turn sees it, unless that one is later work too.`
    : "The thread was idle, so this started at once and `queue` had no effect. Omit `mode` on your next message, unless it is later work: `queue` hides it from a running turn until that turn ends.";

export const OrchestratorMcpThreadSendResult = Schema.Struct({
  dependency: Schema.optional(ThreadResultDependencyBinding),
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  messageId: MessageId,
  runId: RunId,
  taskId: Schema.optional(NodeId),
  status: OrchestrationV2RunStatus,
  delivery: Schema.Literals(["started", "queued", "steered", "restarted"]),
  /** With `steered`: whether the provider has read the message yet. */
  read: Schema.optional(Schema.Boolean),
  next: Schema.optional(Schema.String),
});
export type OrchestratorMcpThreadSendResult = typeof OrchestratorMcpThreadSendResult.Type;

export const LINKED_SEND_RECEIPT_VERSION = "jones.linked-send-receipt/v2";
export const REMOTE_FOLLOW_UP_RECEIPT_VERSION = "jones.remote-followup-receipt/v1";

// Receipt identity must not be silently stripped before the authenticated owner validates it.
const remoteFollowUpStruct = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.flip(
    Schema.flip(Schema.Struct(fields)).check(
      Schema.makeFilter((value) =>
        Reflect.ownKeys(value).every((key) => Object.hasOwn(fields, key)),
      ),
    ),
  );

/** Read-only lookup in the same authenticated origin namespace as SEND. No dispatch on a miss. */
export const OrchestratorMcpThreadSendReceiptLookupInput = remoteFollowUpStruct({
  receiptVersion: Schema.optionalKey(Schema.Literal(LINKED_SEND_RECEIPT_VERSION)),
  threadId: ThreadId,
  clientRequestId: Schema.NonEmptyString,
  requestDigest: Schema.NonEmptyString,
});
export type OrchestratorMcpThreadSendReceiptLookupInput =
  typeof OrchestratorMcpThreadSendReceiptLookupInput.Type;

const sendReceiptResult = <const Version extends string>(version: Version) => {
  const identity = {
    version: Schema.Literal(version),
    environmentId: EnvironmentId,
    threadId: ThreadId,
    clientRequestId: Schema.NonEmptyString,
    requestDigest: Schema.NonEmptyString,
  };
  return Schema.Union([
    remoteFollowUpStruct({
      ...identity,
      outcome: Schema.Literal("accepted"),
      sent: remoteFollowUpStruct(OrchestratorMcpThreadSendResult.fields),
    }).check(Schema.makeFilter((value) => value.sent.threadId === value.threadId)),
    remoteFollowUpStruct({
      ...identity,
      outcome: Schema.Literals(["rejected", "unknown"]),
      sent: Schema.Null,
    }),
  ]);
};

// Keep v1 decoders separate. Its admission refusal cannot certify message non-delivery.
export const OrchestratorMcpThreadSendReceiptLookupResult = sendReceiptResult(
  REMOTE_FOLLOW_UP_RECEIPT_VERSION,
);
export type OrchestratorMcpThreadSendReceiptLookupResult =
  typeof OrchestratorMcpThreadSendReceiptLookupResult.Type;
export const LinkedSendPeerReceipt = sendReceiptResult(LINKED_SEND_RECEIPT_VERSION);
export const PeerSendReceiptResult = Schema.Union([
  OrchestratorMcpThreadSendReceiptLookupResult,
  LinkedSendPeerReceipt,
]);
export type PeerSendReceiptResult = typeof PeerSendReceiptResult.Type;

export const OrchestratorMcpThreadWaitInput = Schema.Struct({
  remoteTaskSend: Schema.optionalKey(RemoteTaskSendProof),
  childProgressForRunId: Schema.optional(RunId),
  observeBlockingQuestions: Schema.optional(Schema.Boolean),
  questionResumeToken: Schema.optional(Schema.String.check(Schema.isMaxLength(16_384))),
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  timeoutMs: Schema.optional(Schema.Finite).annotate({
    description: "Default 30000, max 45000.",
  }),
  untilDelegatedWorkSettled: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Also wait for its delegated and background tasks and their completions to settle. `resultRun` then names the run with its final answer.",
    }),
  ),
  untilOutput: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Also wait for the `output` the run was asked for, which a later turn may submit.",
    }),
  ),
});
export type OrchestratorMcpThreadWaitInput = typeof OrchestratorMcpThreadWaitInput.Type;

export const OrchestratorMcpThreadWaitResult = Schema.Struct({
  observationChanged: Schema.optional(Schema.Boolean),
  remoteObservation: Schema.optional(RemoteTaskObservation),
  pendingQuestionRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  status: OrchestratorMcpThreadStatus,
  timedOut: Schema.Boolean,
  /** Why the waited run stays queued. Present only while it is held. */
  queueHold: Schema.optional(QueuedRunHold),
  next: Schema.optional(OrchestratorMcpRunningTaskNext),
  /** With untilDelegatedWorkSettled, once settled: the run whose reply is the thread's result. */
  resultRun: Schema.optional(
    Schema.Struct({
      runId: RunId,
      status: OrchestrationV2RunStatus,
      /** Present when the receiver selected the result from this original run's work. */
      originalRunId: Schema.optionalKey(RunId),
      acceptedSend: Schema.optionalKey(
        Schema.Struct({
          messageId: MessageId,
          replyItemId: Schema.NullOr(TurnItemId),
          model: Schema.String,
          executedModel: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  ),
  /** What the run returned against the `outputSchema` it was sent with. Absent until submitted. */
  output: Schema.optional(Schema.Json),
});
export type OrchestratorMcpThreadWaitResult = typeof OrchestratorMcpThreadWaitResult.Type;

/**
 * `next` for a run launched by a client outside a thread, which no completion message can reach.
 * The wait is spelled out because agents drop `untilDelegatedWorkSettled` and miss delegated work.
 */
export const orchestratorMcpOutsideLaunchNext = (run: {
  readonly environmentId?: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}) =>
  `Nothing wakes this client when the run ends, even with \`notifyOnCompletion\`. If you owe its result, keep your turn: call \`t3_thread_wait\` with ${JSON.stringify({ ...run, untilDelegatedWorkSettled: true })}, again while \`timedOut\` is true, even if \`status\` is \`completed\` (its delegated work is still open). It is done only when \`timedOut\` is false. If waits keep timing out, call \`t3_thread_read\` on this thread and any \`childThreadId\` in its \`pendingBackgroundTasks\`: a positive \`pendingRequestCount\` or a task with \`needsUserAction\` needs the user; a \`waiting\` status alone does not. Stop sooner only for that or a limit the user set, and say where it stands. Do not wait if the user only wanted it started, someone else follows it, or you already wait on it.`;

export const OrchestratorMcpThreadInterruptInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  /**
   * Stop the thread as its Stop button does instead: interrupt its running
   * turn whichever run that is, hold its queued messages, end its pull request
   * watches and stop every task it delegated. `runId` is then not used.
   */
  stop: Schema.optional(Schema.Boolean),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpThreadInterruptInput = typeof OrchestratorMcpThreadInterruptInput.Type;

export const OrchestratorMcpThreadInterruptResult = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  status: Schema.Union([
    Schema.Literal("interrupt_requested"),
    Schema.Literal("no_active_run"),
    Schema.Literals(["completed", "failed", "cancelled", "interrupted", "rolled_back"]),
  ]),
});
export type OrchestratorMcpThreadInterruptResult = typeof OrchestratorMcpThreadInterruptResult.Type;

export const OrchestratorMcpThreadForceStopInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: ThreadId,
  runId: RunId.annotate({
    description: "The run that ignored Stop. Force stop refuses if a newer run has started.",
  }),
});
export type OrchestratorMcpThreadForceStopInput = typeof OrchestratorMcpThreadForceStopInput.Type;

export const OrchestratorMcpCapabilitiesInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  search: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "Match model ids and labels. Replaces the short list.",
    }),
  ),
  refresh: Schema.optional(
    Schema.Boolean.annotate({
      description: "Re-probe provider model catalogs.",
    }),
  ),
});
export type OrchestratorMcpCapabilitiesInput = typeof OrchestratorMcpCapabilitiesInput.Type;

export const OrchestratorMcpModelOption = Schema.Struct({
  id: Schema.String,
  values: Schema.Array(ProviderOptionSelectionValue),
  default: Schema.optional(ProviderOptionSelectionValue),
});
export type OrchestratorMcpModelOption = typeof OrchestratorMcpModelOption.Type;

export const OrchestratorMcpProviderCapability = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
  displayName: Schema.NullOr(Schema.String),
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      /** Omitted when it only restates the id. */
      label: Schema.optional(Schema.String),
      options: Schema.optional(Schema.Array(OrchestratorMcpModelOption)),
      /** Set only on the user's favorite models. */
      favorite: Schema.optional(Schema.Literal(true)),
    }),
  ),
  /** Models left out of `models`: unlisted visible models, or matches past the cap with `search`. */
  omittedModels: Schema.optional(NonNegativeInt),
  runtimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  canRunChildTask: Schema.Boolean,
  canRunCrossProviderChildTask: Schema.Boolean,
  constraints: Schema.Array(Schema.String),
});
export type OrchestratorMcpProviderCapability = typeof OrchestratorMcpProviderCapability.Type;

/** `senderThreadId` names a thread in the receiving environment, `linkedSender` one elsewhere. */
export const OrchestratorMcpImportedSender = Schema.Struct({
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  senderThreadId: Schema.optional(ThreadId),
  linkedSender: Schema.optional(OrchestrationV2LinkedSender),
});
export type OrchestratorMcpImportedSender = typeof OrchestratorMcpImportedSender.Type;

/** One message of a conversation moved here from another environment. */
export const OrchestratorMcpImportedMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String.check(Schema.isMaxLength(200_000)),
  createdAt: IsoDateTime,
  context: Schema.optional(OrchestrationMessageContext),
  /** Who sent a prompt the user did not type. An older receiver drops it and keeps the message. */
  sender: Schema.optional(OrchestratorMcpImportedSender),
});
export type OrchestratorMcpImportedMessage = typeof OrchestratorMcpImportedMessage.Type;

export const MAX_HANDOFF_SUBAGENT_BRANCHES = 500;

export const OrchestratorMcpThreadImportInput = Schema.Struct({
  group: Schema.optional(ThreadGroup),
  /** Set when the thread was pinned, with its place among the pins. */
  pin: Schema.optional(
    Schema.Struct({
      pinnedAt: Schema.DateTimeUtcFromString,
      orderKey: Schema.NullOr(TrimmedNonEmptyString),
    }),
  ),
  /** Where the conversation comes from; with `handoffId`, this names the import. */
  source: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    handoffId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  /** A No project move carries its folder as a pending tar upload instead of a project. */
  projectId: Schema.optional(ProjectId),
  scratch: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  title: OrchestratorMcpTitle,
  modelSelection: ModelSelection,
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  /** The checkout the thread works in here, already prepared. Omit for the project root. */
  worktreePath: Schema.optional(TrimmedNonEmptyString),
  branch: Schema.optional(GitRefName),
  /**
   * The thread's git work, uploaded with t3_attachment_prepare_upload: a
   * bundle of its branch and working tree. It lands in a new worktree here,
   * which the thread then works in; worktreePath must then be omitted.
   */
  bundle: Schema.optional(
    Schema.Struct({
      attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      uploadToken: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
      branch: Schema.NullOr(GitRefName),
      tip: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
      snapshot: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    }),
  ),
  // Older receivers reject unknown top-level arguments, but silently discard nested fields.
  subagentBranches: Schema.optional(
    Schema.Array(
      Schema.Struct({
        branch: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
        commit: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
      }),
    ).check(Schema.isMaxLength(MAX_HANDOFF_SUBAGENT_BRANCHES)),
  ),
  messages: Schema.Array(OrchestratorMcpImportedMessage).check(Schema.isMaxLength(2_000)),
  /** Set when a message has `context`, so an older receiver refuses instead of dropping it. */
  messageContext: Schema.optional(Schema.Boolean),
  /** Sent as the thread's first message here, so its agent picks up where it left off. */
  continuationPrompt: Schema.optional(OrchestratorMcpPrompt),
});
export type OrchestratorMcpThreadImportInput = typeof OrchestratorMcpThreadImportInput.Type;

/** The message that starts a moved thread's first turn where it landed. */
export const threadMoveMessageId = (threadId: ThreadId) => MessageId.make(`${threadId}:continue`);

/**
 * Whether a user message is the one a move started the thread with. It names the thread it
 * came from as its sender, and clients draw it as a divider instead of a message.
 */
export const isThreadMoveMessage = (message: {
  readonly id: string;
  readonly linkedSender?: unknown;
}): boolean =>
  message.linkedSender !== undefined && /^thread:import:[0-9a-f]+:continue$/.test(message.id);

export const OrchestratorMcpThreadImportResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  /** False when this import already happened; the thread is returned as it is. */
  created: Schema.Boolean,
  runId: Schema.NullOr(RunId),
});
export type OrchestratorMcpThreadImportResult = typeof OrchestratorMcpThreadImportResult.Type;

export const OrchestratorMcpThreadHandoffInput = Schema.Struct({
  environmentId: Schema.optional(
    EnvironmentId.annotate({
      description: "Suggested machine, linked or not. Omit to let the user pick.",
    }),
  ),
  projectId: Schema.optional(
    ProjectId.annotate({
      description: "That environment's project; omit for the one with this thread's repository.",
    }),
  ),
  continuationPrompt: Schema.optional(
    OrchestratorMcpPrompt.annotate({
      description: "What is left to do.",
    }),
  ),
});
export type OrchestratorMcpThreadHandoffInput = typeof OrchestratorMcpThreadHandoffInput.Type;

export const OrchestratorMcpThreadHandoffResult = Schema.Struct({
  /** The user was asked; the thread moves only if they accept. */
  state: Schema.Literal("proposed"),
  /** The suggested environment, when one was named. */
  environmentId: Schema.NullOr(EnvironmentId),
  label: Schema.NullOr(Schema.String),
  message: Schema.String,
});
export type OrchestratorMcpThreadHandoffResult = typeof OrchestratorMcpThreadHandoffResult.Type;

export const OrchestratorMcpEnvironmentLink = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Whether it answered just now. An expired link must be linked again there. */
  status: Schema.Literals(["reachable", "unreachable", "expired"]),
  /** The most the linked environment lets this one's agents do there. */
  access: AuthMcpClientAccess,
  expiresAt: IsoDateTime,
  lastError: Schema.NullOr(Schema.String),
});
export type OrchestratorMcpEnvironmentLink = typeof OrchestratorMcpEnvironmentLink.Type;

export const OrchestratorMcpEnvironmentLinksResult = Schema.Struct({
  environmentId: EnvironmentId,
  links: Schema.Array(OrchestratorMcpEnvironmentLink),
  /** What to do when the machine the user means is not among `links`. */
  notListed: Schema.String,
});
export type OrchestratorMcpEnvironmentLinksResult =
  typeof OrchestratorMcpEnvironmentLinksResult.Type;

export const OrchestratorMcpCapabilitiesResult = Schema.Struct({
  accountRoutingEpochs: Schema.optionalKey(Schema.Array(AccountRoutingEpoch)),
  parentThreadId: Schema.NullOr(ThreadId),
  inheritedProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  inheritedModel: Schema.NullOr(Schema.String),
  inheritedOptions: Schema.optional(Schema.Array(ProviderOptionSelection)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  hostStartAdmission: Schema.optional(HostStartAdmissionSnapshot),
  providers: Schema.Array(OrchestratorMcpProviderCapability),
  features: Schema.Struct({
    dispatcherSlotVersion: ForwardCompatibleOptional(Schema.Literal(DISPATCHER_SLOT_VERSION)),
    threadAttachmentForwardingVersion: Schema.optionalKey(Schema.String),
    // Only this opt-in version certifies rejection of an ordinary linked message.
    linkedSendReceiptVersion: Schema.optional(Schema.Literal(LINKED_SEND_RECEIPT_VERSION)),
    // The follow-up protocol advertises SEND and receipt support independently.
    remoteFollowUpSendVersion: Schema.optional(Schema.Literal(REMOTE_FOLLOW_UP_RECEIPT_VERSION)),
    remoteFollowUpReceiptVersion: Schema.optional(Schema.Literal(REMOTE_FOLLOW_UP_RECEIPT_VERSION)),
    threadContentEvidence: Schema.optional(ThreadContentEvidenceCapability),
    workspaceInspectionVersion: Schema.optionalKey(Schema.String),
    workspaceFetchVersion: Schema.optionalKey(Schema.String),
    worktreePublishVersion: Schema.optionalKey(Schema.String),
    threadHistoryMirrorVersion: Schema.optionalKey(Schema.String),
    remoteTaskObservationVersion: Schema.optional(Schema.String),
    remoteTaskNamedSettlementVersion: Schema.optional(Schema.String),
    remoteTaskSendSettlementVersion: Schema.optional(Schema.String),
    delegatedTaskStopVersion: Schema.optional(Schema.String),
    delegatedLaunchCancellationVersion: Schema.optional(Schema.String),
    delegatedLaunchLookupVersion: Schema.optionalKey(Schema.String),
    remoteAdmissionObservationVersion: Schema.optional(Schema.String),
    remoteAdmissionPeerStatusVersion: Schema.optional(Schema.String),
    remoteAdmissionRetryObservationVersion: Schema.optional(Schema.String),
    remoteAdmissionRecoveryStatusVersion: Schema.optional(Schema.String),
    requestManagement: Schema.optional(Schema.Boolean),
    remoteAdmissionRecoveredResultObservationVersion: Schema.optional(Schema.String),
    remoteAdmissionCapabilitiesRegisterVersion: Schema.optional(Schema.String),
    threadResultRequestVersion: Schema.optional(Schema.String),
    slotPools: Schema.optional(Schema.Boolean),
    structuredWorkflowOutput: Schema.optional(Schema.Boolean),
    appOwnedSubagents: Schema.Boolean,
    asyncPolling: Schema.Boolean,
    cancellation: Schema.Boolean,
    batchThreadCreation: Schema.Boolean,
    threadManagement: Schema.Boolean,
    incrementalThreadRead: Schema.Boolean,
    scheduledTasks: Schema.Boolean,
    ...ScheduledTaskGateFeatureFields,
    maxBatchThreads: Schema.Number,
  }),
});
export type OrchestratorMcpCapabilitiesResult = typeof OrchestratorMcpCapabilitiesResult.Type;

export const OrchestratorMcpScheduleTaskInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: OrchestratorMcpProjectTarget,
  prompt: OrchestratorMcpPrompt,
  schedule: OrchestratorMcpSchedule,
  title: Schema.optional(OrchestratorMcpTitle),
  enabled: Schema.optional(Schema.Boolean.annotate({ description: "Default true." })),
  bindToCurrentThread: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Post here, else new thread per run. Unset: true in own project; updates keep it.",
    }),
  ),
  freshSession: Schema.optional(
    Schema.Boolean.annotate({
      description: "Runs share one thread, each in a fresh session.",
    }),
  ),
  sendMode: Schema.optional(
    Schema.Literals(["queue", "auto"]).annotate({
      description: "Use `auto` when the bound thread's agent waits in one long turn.",
    }),
  ),
  ...ScheduledTaskGateInputFields,
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpScheduleTaskInput = typeof OrchestratorMcpScheduleTaskInput.Type;

const ScheduledTaskModelEdit = Schema.optional(
  Schema.Struct({
    instanceId: ProviderInstanceId,
    model: TrimmedNonEmptyString,
    options: Schema.optional(OrchestratorMcpTargetOptions),
  }).annotate({
    description:
      "Replace the saved account, model and explicit options for an existing new-thread task. Send only scheduledTaskId and modelSelection for the edit. Read the current account with list_scheduled_tasks and allowed options with orchestrator_capabilities. Omitted options use provider defaults.",
  }),
);

/** `schedule_task` creates a task, or updates one when `scheduledTaskId` is given. */
export const OrchestratorMcpSaveScheduledTaskInput = Schema.Struct({
  ...OrchestratorMcpScheduleTaskInput.fields,
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  modelSelection: ScheduledTaskModelEdit,
  prompt: Schema.optional(OrchestratorMcpPrompt),
  schedule: Schema.optional(OrchestratorMcpSchedule),
});
export type OrchestratorMcpSaveScheduledTaskInput =
  typeof OrchestratorMcpSaveScheduledTaskInput.Type;

export const OrchestratorMcpScheduledTask = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  title: Schema.String,
  prompt: Schema.optional(Schema.String).annotate({
    description: "Lists omit it unless `scheduledTaskId` is given.",
  }),
  enabled: Schema.Boolean,
  projectId: ProjectId,
  boundThreadId: Schema.NullOr(ThreadId),
  freshSession: Schema.Boolean,
  threadMode: Schema.optional(ScheduledTaskThreadMode),
  modelSelection: Schema.optional(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      model: TrimmedNonEmptyString,
      options: Schema.optional(Schema.Array(ProviderOptionSelection)),
    }).annotate({
      description:
        "Saved model selection for launching a thread. Bound turns use their thread's model.",
    }),
  ),
  sendMode: ScheduledTask.fields.sendMode,
  schedule: ScheduledTaskSchedule,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: ScheduledTaskRunStatus,
  ...ScheduledTaskDiagnosticsFields,
  ...ScheduledTaskGateSummaryFields,
  lastRunQueued: ScheduledTask.fields.lastRunQueued,
  webhookUrl: Schema.optional(Schema.String).annotate({
    description:
      "Webhook bearer URL, returned only on task creation to callers allowed to run it. Lists and updates omit it; the user can copy it from Settings. Creation may omit it without T3 Connect remote access or run permission.",
  }),
  webhookSignature: Schema.optional(Schema.Literals(["none", "set"])),
  blockedByPolicy: Schema.optional(Schema.String).annotate({
    description: "Present when an administrator's policy stops this task from running.",
  }),
});
export type OrchestratorMcpScheduledTask = typeof OrchestratorMcpScheduledTask.Type;

export const OrchestratorMcpScheduleTaskResult = OrchestratorMcpScheduledTask;
export type OrchestratorMcpScheduleTaskResult = typeof OrchestratorMcpScheduleTaskResult.Type;

export const OrchestratorMcpListScheduledTasksInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: Schema.optional(
    ProjectId.annotate({
      description: "Default: your thread's project, or all outside a thread.",
    }),
  ),
  scheduledTaskId: Schema.optional(ScheduledTaskId),
});
export type OrchestratorMcpListScheduledTasksInput =
  typeof OrchestratorMcpListScheduledTasksInput.Type;

export const OrchestratorMcpListScheduledTasksResult = Schema.Struct({
  tasks: Schema.Array(OrchestratorMcpScheduledTask),
});
export type OrchestratorMcpListScheduledTasksResult =
  typeof OrchestratorMcpListScheduledTasksResult.Type;

export const OrchestratorMcpUpdateScheduledTaskInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  scheduledTaskId: ScheduledTaskId,
  modelSelection: ScheduledTaskModelEdit,
  prompt: Schema.optional(OrchestratorMcpPrompt),
  title: Schema.optional(OrchestratorMcpTitle),
  schedule: Schema.optional(OrchestratorMcpSchedule),
  enabled: Schema.optional(Schema.Boolean),
  bindToCurrentThread: Schema.optional(Schema.Boolean),
  freshSession: Schema.optional(Schema.Boolean),
  sendMode: OrchestratorMcpScheduleTaskInput.fields.sendMode,
  ...ScheduledTaskGateInputFields,
});
export type OrchestratorMcpUpdateScheduledTaskInput =
  typeof OrchestratorMcpUpdateScheduledTaskInput.Type;

// Not trimmed: whitespace in a password matters. The check stays out of the advertised schema.
const PastedSecretValue = Schema.String.check(
  Schema.makeFilter((value: string) => value.length > 0, { expected: "a non-empty string" }),
);

const RequestSecretFields = Schema.Array(
  Schema.Struct({
    name: TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,31}$/)),
    label: TrimmedNonEmptyString,
    placeholder: Schema.optional(TrimmedNonEmptyString),
    secret: Schema.optional(Schema.Boolean).annotate({
      description: "false shows the typed value, e.g. an email.",
    }),
    optional: Schema.optional(Schema.Boolean).annotate({
      description: "true: may be left empty, then missing from `files`.",
    }),
  }),
)
  .check(Schema.isMinLength(1), Schema.isMaxLength(8))
  .check(
    Schema.makeFilter((fields) =>
      new Set(fields.map((field) => field.name)).size === fields.length
        ? true
        : "Field names must be unique.",
    ),
  );

export const OrchestratorMcpRequestSecretInput = Schema.Struct({
  label: TrimmedNonEmptyString.annotate({
    description: "Card title, such as 'GitHub webhook secret'.",
  }),
  reason: TrimmedNonEmptyString.annotate({
    description: "What it is for and where to get it. A link goes in `url`.",
  }),
  url: Schema.optional(
    TrimmedNonEmptyString.check(
      Schema.makeFilter((value) => secretRequestPageUrl(value) !== null, {
        expected: "an http(s) URL",
      }),
    ),
  ).annotate({
    description: "Sign-in or setup page for the value. Shown as a button.",
  }),
  placeholder: Schema.optional(TrimmedNonEmptyString),
  delivery: Schema.optional(Schema.Literals(["secretRef", "file"])).annotate({
    description: "secretRef (default) for a T3 tool; file for a command.",
  }),
  fields: Schema.optional(RequestSecretFields).annotate({
    description:
      'Values only the user has, in one card, e.g. email + password, with delivery "file". Returns `files` by name.',
  }),
  value: Schema.optional(PastedSecretValue).annotate({
    description: "Pasted in this thread; no card.",
  }),
  /** Default 10 minutes. */
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 60 * 60 * 1_000 })),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId).annotate({
    description: "Retry key.",
  }),
});
export type OrchestratorMcpRequestSecretInput = typeof OrchestratorMcpRequestSecretInput.Type;

export const OrchestratorMcpRequestSecretResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("saved"),
    secretRef: SecretRef.annotate({
      description: "One-use. Pass to a tool that accepts a secretRef. You never see the value.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("saved").annotate({ description: "file holds the value." }),
    file: Schema.String.annotate({
      description:
        "Owner-only file with the value. Read it inside commands and never print it. Deleted after 24 hours.",
    }),
    note: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    status: Schema.Literal("saved"),
    files: Schema.Record(Schema.String, Schema.String).annotate({
      description: "One file per field name, used like `file`.",
    }),
    note: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    status: Schema.Literals(["declined", "cancelled", "timed_out"]).annotate({
      description:
        "declined: user chose not to; don't ask again. cancelled: ended with the run. timed_out: no answer in time. After cancelled or timed_out, ask again with a new `clientRequestId` only if still needed.",
    }),
    note: Schema.optional(Schema.String).annotate({ description: "What to do next." }),
  }),
]);
export type OrchestratorMcpRequestSecretResult = typeof OrchestratorMcpRequestSecretResult.Type;

export const OrchestratorMcpEnvironmentLinkInput = Schema.Struct({
  environmentId: Schema.optional(EnvironmentId).annotate({
    description:
      "The machine, when known, e.g. from a mentioned machine. Otherwise the user picks it in the card.",
  }),
  url: Schema.optional(TrimmedNonEmptyString).annotate({
    description:
      "Only an address the user gave: https, Tailscale, LAN or loopback. Never guess one.",
  }),
  hint: Schema.optional(TrimmedNonEmptyString).annotate({
    description: 'The user\'s words for the machine, e.g. "vps". Preselects it in the card.',
  }),
  reason: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "One sentence for the card.",
  }),
  requestedAccess: Schema.optional(AuthMcpClientAccess).annotate({
    description: "Suggested access. The user picks; default approval-required.",
  }),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpEnvironmentLinkInput = typeof OrchestratorMcpEnvironmentLinkInput.Type;

export const OrchestratorMcpEnvironmentLinkResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("pending").annotate({
      description:
        "The card is waiting for the user. Their answer arrives as a message in this thread.",
    }),
    turnItemId: TurnItemId,
  }),
  Schema.Struct({
    status: Schema.Literal("linked"),
    environmentId: EnvironmentId.annotate({
      description: "Pass it as environmentId to act there; t3_environment_links lists it.",
    }),
    label: Schema.String,
    access: AuthMcpClientAccess.annotate({ description: "The access the user chose." }),
  }),
  Schema.Struct({
    status: Schema.Literals(["declined", "cancelled"]).annotate({
      description:
        "declined: the user chose not to. cancelled: the card closed unanswered, when the thread was stopped or archived.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    message: Schema.String.annotate({
      description: "Why the other environment refused the link, as the user saw it.",
    }),
  }),
]);
export type OrchestratorMcpEnvironmentLinkResult = typeof OrchestratorMcpEnvironmentLinkResult.Type;

export const OrchestratorMcpEnvironmentUnlinkInput = Schema.Struct({
  environmentId: EnvironmentId.annotate({
    description: "The linked environment to forget, from t3_environment_links.",
  }),
});
export type OrchestratorMcpEnvironmentUnlinkInput =
  typeof OrchestratorMcpEnvironmentUnlinkInput.Type;

export const OrchestratorMcpEnvironmentUnlinkResult = Schema.Struct({
  environmentId: EnvironmentId,
  removed: Schema.Boolean,
  endedThere: Schema.Boolean,
});
export type OrchestratorMcpEnvironmentUnlinkResult =
  typeof OrchestratorMcpEnvironmentUnlinkResult.Type;

export const OrchestratorMcpDeleteScheduledTaskInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  scheduledTaskId: ScheduledTaskId,
});
export type OrchestratorMcpDeleteScheduledTaskInput =
  typeof OrchestratorMcpDeleteScheduledTaskInput.Type;

export const OrchestratorMcpDeleteScheduledTaskResult = Schema.Struct({
  scheduledTaskId: ScheduledTaskId,
  deleted: Schema.Boolean,
});
export type OrchestratorMcpDeleteScheduledTaskResult =
  typeof OrchestratorMcpDeleteScheduledTaskResult.Type;

export class OrchestratorMcpFailure extends Schema.TaggedError<OrchestratorMcpFailure>()(
  "OrchestratorMcpFailure",
  {
    code: Schema.Literals([
      "remote_admission_pending",
      "remote_admission_denied",
      "capability_denied",
      "parent_not_active",
      "provider_unavailable",
      "model_unavailable",
      "runtime_mode_escalation_denied",
      "interaction_mode_escalation_denied",
      "task_not_found",
      "task_not_cancellable",
      "thread_not_found",
      "run_not_found",
      "thread_not_sendable",
      "thread_not_interruptible",
      "attach_required",
      "invalid_request",
      "content_revision_mismatch",
      "content_evidence_unavailable",
      "request_conflict",
      "launch_fenced",
      "orchestration_error",
      "thread_credential_required",
      "target_required",
    ]),
    message: Schema.String,
    details: Schema.optionalKey(
      Schema.Struct({
        accountRouting: Schema.optionalKey(
          Schema.Struct({
            code: Schema.NonEmptyString,
            reason: Schema.optionalKey(Schema.NonEmptyString),
            nextResetAt: Schema.optionalKey(IsoDateTime),
          }),
        ),
        delegatedTaskStop: Schema.optionalKey(DelegatedTaskStopUnconfirmed),
      }),
    ),
    deliveryDisposition: Schema.optionalKey(DispatcherDestinationUnreachable),
    dependency: Schema.optionalKey(ThreadResultDependencyBinding),
    delegationLookup: Schema.optionalKey(
      Schema.Struct({ ...OrchestratorMcpDelegateTaskLookupInput.fields, taskId: NodeId }),
    ),
    remoteAdmission: Schema.optionalKey(
      Schema.Struct({
        id: Schema.NonEmptyString,
        bindingDigest: RemoteAdmissionDigest,
        status: RemoteAdmissionStatus,
      }),
    ),
  },
) {}

export const OrchestratorMcpThreadSettleInput = Schema.Struct({
  projectRemaining: Schema.optional(
    SettlementProjectRemaining.annotate({
      description:
        "Known remaining project work to show as notification bullets after this thread settles. Up to 64 nonempty printable single-line items, each at most 2048 UTF-8 bytes. Retries preserve the originally accepted items.",
    }),
  ),
  answer: Schema.optional(SettlementAnswer),
  clientRequestId: OrchestratorMcpClientRequestId,
});
export type OrchestratorMcpThreadSettleInput = typeof OrchestratorMcpThreadSettleInput.Type;

export const OrchestratorMcpThreadSettleResult = Schema.Struct({
  status: Schema.Literal("accepted"),
  threadId: ThreadId,
  runId: RunId,
  clientRequestId: OrchestratorMcpClientRequestId,
});
export type OrchestratorMcpThreadSettleResult = typeof OrchestratorMcpThreadSettleResult.Type;
