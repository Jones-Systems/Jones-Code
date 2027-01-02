import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskLiveness } from "@t3tools/contracts/jones/delegatedTaskLiveness";
import {
  ORCHESTRATOR_MCP_TASK_LIST_DEFAULT_LIMIT,
  type OrchestratorMcpTaskListCounts,
  type OrchestratorMcpTaskListInput,
  type OrchestratorMcpTaskListItem,
  type OrchestratorMcpTaskListResult,
  type OrchestratorMcpTaskListStatusFilter,
} from "@t3tools/contracts/jones/taskRoster";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";

/**
 * Classifies every task into one mutually exclusive bucket matching `runningAgents/model.ts`
 * (`needsInput`, `starting`, `unknown`, `active`, `completed`, `failed`, `cancelled`) summing to `totalLaunches`.
 */
export function countTaskRoster(
  items: ReadonlyArray<Pick<OrchestratorMcpTaskListItem, "status" | "liveness">>,
): OrchestratorMcpTaskListCounts {
  let active = 0;
  let starting = 0;
  let needsInput = 0;
  let unknown = 0;
  let completed = 0;
  let failed = 0;
  let cancelled = 0;

  for (const item of items) {
    if (item.liveness === "terminal") {
      if (item.status === "completed") completed += 1;
      else if (item.status === "failed") failed += 1;
      else cancelled += 1;
    } else if (item.liveness === "needs_input") {
      needsInput += 1;
    } else if (item.liveness === "starting") {
      starting += 1;
    } else if (item.liveness === "unknown") {
      unknown += 1;
    } else {
      active += 1;
    }
  }

  return {
    active,
    starting,
    needsInput,
    unknown,
    completed,
    failed,
    cancelled,
    totalLaunches: items.length,
  };
}

export function matchesTaskListStatusFilter(
  item: Pick<OrchestratorMcpTaskListItem, "status" | "liveness">,
  filter: OrchestratorMcpTaskListStatusFilter,
): boolean {
  if (filter === "open") return item.liveness !== "terminal";
  if (
    filter === "active" ||
    filter === "needs_input" ||
    filter === "unknown" ||
    filter === "terminal"
  ) {
    return item.liveness === filter;
  }
  if (filter === "starting") {
    return item.status === "starting" || item.liveness === "starting";
  }
  return item.status === filter;
}

const LIVENESS_SORT_RANK: Readonly<Record<DelegatedTaskLiveness, number>> = {
  needs_input: 0,
  unknown: 1,
  active: 2,
  starting: 3,
  terminal: 4,
};

/**
 * Orders actionable/open tasks ahead of terminal tasks, and newest evidence first within each tier.
 */
function sortTaskRoster(
  items: ReadonlyArray<OrchestratorMcpTaskListItem>,
): ReadonlyArray<OrchestratorMcpTaskListItem> {
  return [...items].sort((left, right) => {
    const rankDiff = LIVENESS_SORT_RANK[left.liveness] - LIVENESS_SORT_RANK[right.liveness];
    if (rankDiff !== 0) return rankDiff;
    const leftMs = left.lastEvidenceAt === null ? -Infinity : Date.parse(left.lastEvidenceAt);
    const rightMs = right.lastEvidenceAt === null ? -Infinity : Date.parse(right.lastEvidenceAt);
    if (leftMs !== rightMs) return rightMs - leftMs;
    return left.taskId.localeCompare(right.taskId);
  });
}

export function isOwnedDelegatedTask(
  task: Pick<
    OrchestrationV2Subagent,
    "origin" | "threadId" | "childThreadId" | "remoteChild" | "driver"
  >,
  parentThreadId: ThreadId,
): boolean {
  return (
    task.origin === "app_owned" &&
    task.threadId === parentThreadId &&
    (task.childThreadId !== null || task.remoteChild !== undefined || task.driver === "remote")
  );
}

/**
 * Strips default `false` and `null` noise fields from a roster row while preserving
 * explicit `lastEvidenceAt: null` (absent liveness evidence) and every active flag.
 */
export function slimTaskListItem(item: OrchestratorMcpTaskListItem): OrchestratorMcpTaskListItem {
  return {
    taskId: item.taskId,
    ...(item.title != null ? { title: item.title } : {}),
    status: item.status,
    workState: item.workState,
    liveness: item.liveness,
    ...(item.childThreadId != null ? { childThreadId: item.childThreadId } : {}),
    ...(item.remoteChild !== undefined ? { remoteChild: item.remoteChild } : {}),
    ...(item.link !== undefined ? { link: item.link } : {}),
    providerInstanceId: item.providerInstanceId,
    ...(item.model != null ? { model: item.model } : {}),
    lastEvidenceAt: item.lastEvidenceAt,
    ...(item.hasPendingQuestion === true ? { hasPendingQuestion: true } : {}),
    ...(item.pendingApproval != null ? { pendingApproval: item.pendingApproval } : {}),
    ...(item.waitReason !== undefined ? { waitReason: item.waitReason } : {}),
  };
}

export function buildTaskListResult(input: {
  readonly parentThreadId: ThreadId;
  readonly items: ReadonlyArray<OrchestratorMcpTaskListItem>;
  readonly query: OrchestratorMcpTaskListInput;
}): OrchestratorMcpTaskListResult {
  const counts = countTaskRoster(input.items);
  const defaultUnfiltered = input.query.status === undefined;
  const filtered = defaultUnfiltered
    ? input.items.filter((item) => item.liveness !== "terminal")
    : input.items.filter((item) => matchesTaskListStatusFilter(item, input.query.status!));
  const terminalOmitted = defaultUnfiltered ? input.items.length - filtered.length : 0;
  const sorted = sortTaskRoster(filtered);
  const limit = input.query.limit ?? ORCHESTRATOR_MCP_TASK_LIST_DEFAULT_LIMIT;
  const tasks = sorted.slice(0, limit).map(slimTaskListItem);
  return {
    parentThreadId: input.parentThreadId,
    tasks,
    counts,
    truncated: sorted.length > tasks.length,
    ...(terminalOmitted > 0 ? { terminalOmitted } : {}),
  };
}
