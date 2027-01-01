import type { NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestratorMcpTaskListInput,
  OrchestratorMcpTaskListItem,
  OrchestratorMcpTaskListResult,
} from "@t3tools/contracts/jones/taskRoster";
import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { delegatedTaskProgress } from "@t3tools/provider-core/server/subagentProjection";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
} from "../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import {
  observedQuestionCount,
  observedWaitReason,
} from "../remoteDelegation/BlockingQuestions.ts";
import {
  deriveLocalTaskLiveness,
  deriveRemoteTaskLiveness,
  isTerminalDelegatedStatus,
  latestIsoTimestamp,
} from "./liveness.ts";
import { buildTaskListResult, isOwnedDelegatedTask } from "./roster.ts";

export interface ReadParentTaskRosterDeps {
  readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  readonly remoteDelegation: RemoteDelegation.RemoteDelegation["Service"];
  readonly loadParentSubagents: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Subagent>, OrchestratorMcpFailure>;
  readonly hasOutgoingDependencies: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, OrchestratorMcpFailure>;
  readonly delegatedTaskRun: (
    childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
    task: OrchestrationV2Subagent,
  ) => OrchestrationV2Run | undefined;
  readonly taskStatusForRun: (
    run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
  ) => OrchestratorMcpDelegateTaskResult["status"];
  readonly pendingTaskApproval: (
    child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
    taskId: NodeId,
    originalRun: OrchestrationV2Run | undefined,
  ) => OrchestratorMcpDelegateTaskResult["pendingApproval"];
  readonly mapThreadManagementError: (error: unknown) => OrchestratorMcpFailure;
}

const readTaskListItem = Effect.fn("TaskRoster.readTaskListItem")(function* (
  scope: McpThreadInvocationScope,
  task: OrchestrationV2Subagent,
  deps: ReadParentTaskRosterDeps,
): Effect.fn.Return<OrchestratorMcpTaskListItem, OrchestratorMcpFailure> {
  const remoteChildSummary =
    task.remoteChild === undefined
      ? undefined
      : {
          environmentId: task.remoteChild.environmentId,
          threadId: task.remoteChild.threadId,
          label: task.remoteChild.label,
        };

  // Fast path for already-settled tasks: no child projection or peer read needed, zero mutations.
  if (
    task.result !== null &&
    (task.status === "completed" ||
      task.status === "failed" ||
      task.status === "cancelled" ||
      task.status === "interrupted")
  ) {
    const modelSelection = task.modelSelection ?? {
      instanceId: task.providerInstanceId,
      model: task.model,
    };
    return {
      taskId: task.id,
      title: task.title ?? task.remoteChild?.title ?? null,
      status: task.status,
      workState: "result_available",
      liveness: "terminal",
      childThreadId: task.childThreadId,
      ...(remoteChildSummary === undefined ? {} : { remoteChild: remoteChildSummary }),
      ...(task.childThreadId !== null
        ? {
            link: formatThreadLink(
              { environmentId: scope.environmentId, threadId: task.childThreadId },
              task.title ?? undefined,
            ),
          }
        : task.remoteChild !== undefined
          ? { link: formatThreadLink(task.remoteChild, task.remoteChild.title) }
          : {}),
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      lastEvidenceAt: latestIsoTimestamp([task.completedAt, task.updatedAt, task.startedAt]),
      hasPendingQuestion: false,
      pendingApproval: null,
    } satisfies OrchestratorMcpTaskListItem;
  }

  if (task.childThreadId === null) {
    const awaitingAdmission =
      task.remoteChild === undefined && task.status === "waiting" && task.result === null;
    // Query peer status only when remoteChild is bound: unbound refresh forks followers.
    const remoteRunStatus =
      task.result === null && task.remoteChild !== undefined
        ? yield* deps.remoteDelegation.runStatus(scope, task)
        : null;
    const observedAt = remoteRunStatus !== null ? yield* DateTime.now : null;
    const status: OrchestratorMcpTaskListItem["status"] =
      task.result === null
        ? remoteRunStatus === "starting"
          ? "starting"
          : remoteRunStatus === "queued"
            ? "queued"
            : "running"
        : task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
          ? task.status
          : "completed";
    const terminal = isTerminalDelegatedStatus(status);
    const observation =
      deps.threadManagement.readRemoteTaskObservation === undefined
        ? undefined
        : yield* deps.threadManagement.readRemoteTaskObservation(scope.thread.threadId, task.id);
    const waitReason = awaitingAdmission
      ? yield* deps.remoteDelegation.unboundWaitReason(task)
      : observedWaitReason(observation);
    const hasPendingQuestion =
      !terminal && observedQuestionCount(observation?.blockingQuestions) > 0;
    const { liveness, lastEvidenceAt } = deriveRemoteTaskLiveness({
      task,
      status,
      remoteRunStatus,
      awaitingAdmission,
      hasPendingQuestion,
      waitReason,
      observedAt,
    });
    return {
      taskId: task.id,
      title: task.title ?? task.remoteChild?.title ?? null,
      status,
      workState: terminal ? "result_available" : "working",
      liveness,
      childThreadId: null,
      ...(remoteChildSummary === undefined ? {} : { remoteChild: remoteChildSummary }),
      ...(task.remoteChild === undefined
        ? {}
        : { link: formatThreadLink(task.remoteChild, task.remoteChild.title) }),
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      lastEvidenceAt,
      hasPendingQuestion,
      pendingApproval: null,
      ...(waitReason === undefined ? {} : { waitReason }),
    } satisfies OrchestratorMcpTaskListItem;
  }

  const childControlsResult = yield* deps.threadManagement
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
      { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
    )
    .pipe(Effect.result);

  if (childControlsResult._tag === "Failure") {
    if (childControlsResult.failure._tag === "OrchestratorProjectionError") {
      const { liveness, lastEvidenceAt } = deriveLocalTaskLiveness({
        task,
        childLoaded: false,
        childRun: undefined,
        effectiveRun: undefined,
        status: "running",
        workState: "working",
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      return {
        taskId: task.id,
        title: task.title,
        status: "running",
        workState: "working",
        liveness,
        childThreadId: task.childThreadId,
        providerInstanceId: task.providerInstanceId,
        model: task.model,
        lastEvidenceAt,
        hasPendingQuestion: false,
        pendingApproval: null,
      } satisfies OrchestratorMcpTaskListItem;
    }
    return yield* deps.mapThreadManagementError(childControlsResult.failure);
  }

  const { limitedRunIds, subagents } = yield* deps.threadManagement
    .delegatedWaitState(task.childThreadId, childControlsResult.success)
    .pipe(Effect.mapError(deps.mapThreadManagementError));
  const childControls = { ...childControlsResult.success, subagents };
  const childRun = deps.delegatedTaskRun(childControls, task);
  const progress = delegatedTaskProgress(childControls, { limitedRunIds });
  const followupRuns =
    childRun?.delegatedTaskId === task.id ? delegatedTaskRuns(childControls, task.id) : undefined;
  const taskResultRun =
    followupRuns === undefined
      ? progress.resultRun
      : delegatedTaskResultRun(
          followupRuns,
          task.cancelledRunId === undefined ? childControls.messages : [],
          limitedRunIds,
        );
  const dependencyDuty = yield* deps.hasOutgoingDependencies(task.childThreadId);
  const taskWorkState = dependencyDuty
    ? "waiting_for_children"
    : followupRuns === undefined
      ? progress.state
      : !isTerminalDelegatedStatus(deps.taskStatusForRun(taskResultRun))
        ? "working"
        : delegatedTaskAwaitsWork(followupRuns, childControls)
          ? "waiting_for_children"
          : "result_available";
  const heldForRestart =
    task.result === null &&
    taskWorkState === "result_available" &&
    (yield* deps.threadManagement
      .delegatedTaskResultPending(task.childThreadId, childRun?.delegatedTaskId)
      .pipe(Effect.mapError(deps.mapThreadManagementError)));
  const recoveredQuestion =
    taskResultRun !== undefined &&
    (yield* deps.threadManagement
      .recoveredQuestionPending(task.childThreadId, taskResultRun, childControls.runtimeRequests)
      .pipe(Effect.mapError(deps.mapThreadManagementError)));
  const workState =
    task.result !== null ? "result_available" : heldForRestart ? "working" : taskWorkState;
  const runStatus = deps.taskStatusForRun(taskResultRun ?? childRun);
  const status =
    task.result !== null
      ? deps.taskStatusForRun(
          task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
            ? { status: task.status }
            : childRun,
        )
      : workState === "result_available"
        ? task.cancelledRunId !== undefined && runStatus === "completed"
          ? "interrupted"
          : runStatus
        : runStatus === "queued" || runStatus === "starting"
          ? runStatus
          : "running";
  const executionRun = taskResultRun ?? childRun;
  const activeRun = ThreadManagementService.latestActiveRun({
    runs: followupRuns ?? childControls.runs,
  });
  const modelSelection = executionRun?.modelSelection ??
    childControls.thread.modelSelection ?? {
      instanceId: task.providerInstanceId,
      model: task.model,
    };
  const hasPendingQuestion =
    !isTerminalDelegatedStatus(status) &&
    (recoveredQuestion ||
      childControls.runtimeRequests.some(
        (request) =>
          request.kind === "user_input" &&
          request.status === "pending" &&
          request.responseCapability.type === "live",
      ));
  const pendingApproval =
    isTerminalDelegatedStatus(status) || task.completionDelivery?.state === "disposed"
      ? null
      : deps.pendingTaskApproval(childControls, task.id, childRun);
  const { liveness, lastEvidenceAt } = deriveLocalTaskLiveness({
    task,
    childLoaded: true,
    childRun,
    effectiveRun: executionRun,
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

  return {
    taskId: task.id,
    title: task.title ?? childControls.thread.title ?? null,
    status,
    workState,
    liveness,
    childThreadId: task.childThreadId,
    link: formatThreadLink(
      { environmentId: scope.environmentId, threadId: task.childThreadId },
      childControls.thread.title,
    ),
    providerInstanceId: modelSelection.instanceId,
    model: modelSelection.model,
    lastEvidenceAt,
    hasPendingQuestion,
    pendingApproval,
  } satisfies OrchestratorMcpTaskListItem;
});

/**
 * Reads all app-owned delegated tasks for the calling parent thread without mutating
 * completion delivery or acknowledgement state.
 */
export const readParentTaskRoster = Effect.fn("TaskRoster.readParentTaskRoster")(function* (
  scope: McpThreadInvocationScope,
  input: OrchestratorMcpTaskListInput,
  deps: ReadParentTaskRosterDeps,
): Effect.fn.Return<OrchestratorMcpTaskListResult, OrchestratorMcpFailure> {
  const subagents = yield* deps.loadParentSubagents(scope.thread.threadId);
  const ownedTasks = subagents.filter((task) => isOwnedDelegatedTask(task, scope.thread.threadId));
  const items = yield* Effect.forEach(ownedTasks, (task) => readTaskListItem(scope, task, deps), {
    concurrency: 4,
  });
  return buildTaskListResult({
    parentThreadId: scope.thread.threadId,
    items,
    query: input,
  });
});
