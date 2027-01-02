import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  IsoDateTime,
  NodeId,
  NonNegativeInt,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "../baseSchemas.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { ProviderRequestKind } from "../providerPolicy.ts";
import {
  OrchestratorMcpDelegatedTaskStatus,
  OrchestratorMcpRemoteWaitReason,
  clampedPositiveInt,
} from "../orchestratorMcp.ts";
import { DelegatedTaskLiveness } from "./delegatedTaskLiveness.ts";

export const ORCHESTRATOR_MCP_TASK_LIST_DEFAULT_LIMIT = 50;
export const ORCHESTRATOR_MCP_TASK_LIST_MAX_LIMIT = 200;

export const OrchestratorMcpTaskListStatusFilter = Schema.Literals([
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "active",
  "needs_input",
  "unknown",
  "terminal",
  "open",
]);
export type OrchestratorMcpTaskListStatusFilter = typeof OrchestratorMcpTaskListStatusFilter.Type;

export const OrchestratorMcpTaskListInput = Schema.Struct({
  status: Schema.optional(
    OrchestratorMcpTaskListStatusFilter.annotate({
      description:
        "Filter returned tasks by status (queued, starting, running, waiting, completed, failed, cancelled, interrupted), liveness (active, needs_input, unknown, terminal), or 'open' for all non-terminal tasks. Summary counts always cover every task owned by this thread.",
    }),
  ),
  limit: Schema.optional(
    clampedPositiveInt(ORCHESTRATOR_MCP_TASK_LIST_MAX_LIMIT).annotate({
      description: `Maximum number of tasks to return (default ${ORCHESTRATOR_MCP_TASK_LIST_DEFAULT_LIMIT}, max ${ORCHESTRATOR_MCP_TASK_LIST_MAX_LIMIT}). Summary counts always cover every task owned by this thread.`,
    }),
  ),
});
export type OrchestratorMcpTaskListInput = typeof OrchestratorMcpTaskListInput.Type;

export const OrchestratorMcpTaskListItem = Schema.Struct({
  taskId: NodeId,
  /** Omitted when null; legacy payloads may pass `null`. */
  title: Schema.optional(Schema.NullOr(Schema.String)),
  status: OrchestratorMcpDelegatedTaskStatus,
  workState: Schema.Literals(["working", "waiting_for_children", "result_available"]),
  liveness: DelegatedTaskLiveness,
  /** Omitted for remote tasks (see `remoteChild`); legacy payloads may pass `null`. */
  childThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  /** The linked environment and thread a remote task runs as. */
  remoteChild: Schema.optional(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, label: Schema.String }),
  ),
  link: Schema.optional(Schema.String),
  providerInstanceId: ProviderInstanceId,
  /** Omitted when null; legacy payloads may pass `null`. */
  model: Schema.optional(Schema.NullOr(Schema.String)),
  lastEvidenceAt: Schema.NullOr(IsoDateTime),
  /** Present (`true`) only when the task has a pending question; omitted when false. */
  hasPendingQuestion: Schema.optional(Schema.Boolean),
  pendingApproval: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ requestId: RuntimeRequestId, kind: ProviderRequestKind, runId: RunId }),
    ),
  ),
  waitReason: Schema.optionalKey(OrchestratorMcpRemoteWaitReason),
});
export type OrchestratorMcpTaskListItem = typeof OrchestratorMcpTaskListItem.Type;

export const OrchestratorMcpTaskListCounts = Schema.Struct({
  active: NonNegativeInt,
  starting: NonNegativeInt,
  needsInput: NonNegativeInt,
  unknown: NonNegativeInt,
  completed: NonNegativeInt,
  failed: NonNegativeInt,
  cancelled: NonNegativeInt,
  totalLaunches: NonNegativeInt,
});
export type OrchestratorMcpTaskListCounts = typeof OrchestratorMcpTaskListCounts.Type;

export const OrchestratorMcpTaskListResult = Schema.Struct({
  parentThreadId: ThreadId,
  tasks: Schema.Array(OrchestratorMcpTaskListItem),
  counts: OrchestratorMcpTaskListCounts,
  truncated: Schema.Boolean,
  /** Terminal tasks omitted by the default unfiltered view; pass `status: "terminal"` or a specific terminal status to list them. */
  terminalOmitted: Schema.optional(NonNegativeInt),
});
export type OrchestratorMcpTaskListResult = typeof OrchestratorMcpTaskListResult.Type;
