import type { DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { makeDependencyStore } from "../threadResultDependencies/DependencyStore.ts";
import { rotationIsDue } from "./rotationPolicy.ts";
import { dispatcherDigest, readSlot } from "./slotStore.ts";

type Binding = NonNullable<DispatcherSlotState["binding"]>;
export type RotationTarget = Pick<Binding, "threadId" | "threadCreatedAt" | "projectId"> & {
  readonly revision: number;
  readonly modelSelection: ModelSelection;
};

const blockingRuns = ["preparing", "queued", "starting", "running", "waiting"] as const;
const terminalTasks = new Set(["completed", "failed", "cancelled", "interrupted"]);

export function subagentBlocksRotation(
  task: Pick<OrchestrationV2Subagent, "status" | "workflow" | "completionDelivery">,
): boolean {
  return (
    !terminalTasks.has(task.status) ||
    task.workflow?.agents.some((agent) => agent.state === "queued" || agent.state === "running") ===
      true ||
    task.completionDelivery?.state === "pending" ||
    task.completionDelivery?.state === "claimed"
  );
}

export const readRotationTarget = Effect.fn("DispatcherSlotService.readRotationTarget")(function* (
  projections: Pick<
    ProjectionStoreV2["Service"],
    "getThreadShell" | "getThreadRecords" | "hasPendingDelegatedCompletion"
  >,
  hasUnsettledCheckpointCapture: OrchestratorV2["Service"]["hasUnsettledCheckpointCapture"],
  expected?: RotationTarget,
) {
  const sql = yield* SqlClient.SqlClient;
  const { binding, revision } = yield* readSlot();
  if (
    !binding ||
    (expected &&
      (revision !== expected.revision ||
        binding.threadId !== expected.threadId ||
        binding.threadCreatedAt !== expected.threadCreatedAt ||
        binding.projectId !== expected.projectId))
  )
    return null;

  const { threadId, threadCreatedAt, projectId } = binding;
  const shell = yield* projections.getThreadShell(threadId);
  if (
    !shell ||
    shell.id !== threadId ||
    shell.projectId !== projectId ||
    DateTime.formatIso(shell.createdAt) !== threadCreatedAt ||
    shell.archivedAt !== null ||
    shell.deletedAt !== null ||
    shell.activeRunId !== null ||
    shell.status === "failed" ||
    shell.pendingRuntimeRequest !== null ||
    shell.blockedOnThreadWait === true ||
    (shell.pendingBackgroundTasks?.length ?? 0) > 0 ||
    (shell.runningSubagentCount ?? 0) > 0 ||
    shell.pullRequests?.some((link) => link.watch !== undefined) ||
    !shell.modelSelection ||
    shell.modelSelection.instanceId !== shell.providerInstanceId ||
    (expected &&
      dispatcherDigest(shell.modelSelection) !== dispatcherDigest(expected.modelSelection))
  )
    return null;

  const [completed] = yield* sql<{ runs: number; lastAt: string | null }>`
    SELECT COUNT(*) AS runs, MAX(COALESCE(completed_at, requested_at)) AS lastAt
    FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND status = 'completed'
  `;
  if (!completed || completed.lastAt === null) return null;
  const providerThreadId = shell.activeProviderThreadId;
  const usage =
    providerThreadId === null
      ? undefined
      : (yield* projections.getThreadRecords(threadId, ["providerTurns"], {
          providerTurnThreadIds: [providerThreadId],
          latestProviderTurnUsageOnly: true,
        })).providerTurns[0]?.tokenUsage;
  if (
    !rotationIsDue({
      now: DateTime.toEpochMillis(yield* DateTime.now),
      threadCreatedAt: Date.parse(threadCreatedAt),
      completedRuns: completed.runs,
      lastCompletedAt: Date.parse(completed.lastAt),
      usedTokens: usage?.usedTokens ?? null,
    })
  )
    return null;

  const records = yield* projections.getThreadRecords(
    threadId,
    ["runs", "runtimeRequests", "providerThreads", "providerSessions", "subagents"],
    { runStatuses: blockingRuns, runtimeRequestStatuses: ["pending"] },
  );
  if (
    records.runs.length > 0 ||
    records.runtimeRequests.length > 0 ||
    records.providerThreads.some((thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0) ||
    records.providerSessions.some((session) =>
      ["starting", "running", "waiting"].includes(session.status),
    ) ||
    records.subagents.some(subagentBlocksRotation) ||
    (yield* projections.hasPendingDelegatedCompletion(threadId)) !== false
  )
    return null;

  const tables = makeJonesTablePresence(sql);
  if (!(yield* tables("jones_thread_result_dependencies"))) return null;
  const { outgoing, owed } = yield* makeDependencyStore(sql, tables).duties(threadId);
  if (outgoing !== 0 || owed !== 0) return null;
  const [schedules] = yield* sql<{ found: number }>`
    SELECT EXISTS (
      SELECT 1 FROM scheduled_tasks
      WHERE (thread_id = ${threadId} AND (enabled = 1 OR last_run_status = 'running'))
        OR pending_outcome_thread_id = ${threadId}
    ) AS found
  `;
  if (schedules?.found !== 0 || (yield* hasUnsettledCheckpointCapture(threadId)) !== false)
    return null;

  return {
    threadId,
    threadCreatedAt,
    projectId,
    revision,
    modelSelection: shell.modelSelection,
  } satisfies RotationTarget;
});
