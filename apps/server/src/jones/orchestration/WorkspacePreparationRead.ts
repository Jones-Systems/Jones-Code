import { CommandId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { findSqliteReaderAdmissionFailure } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import type { RecordedStoredEvent } from "../../orchestration-v2/RecordedTypes.ts";
import { WORKSPACE_PREPARATION_INPUT } from "./QueueHoldProvenance.ts";

// Progress and Stop keep the preparation item's start. Each retry starts a new
// interval even under a frozen clock. The original interval starts at run birth.
export const nextPreparationStart = (
  now: DateTime.Utc,
  previous: DateTime.Utc | null,
  requested: DateTime.Utc,
) =>
  DateTime.makeUnsafe(
    Math.max(
      DateTime.toEpochMillis(now),
      DateTime.toEpochMillis(previous ?? requested) + 1,
      DateTime.toEpochMillis(requested) + 1,
    ),
  );

export const preparationItemFor = (items: readonly OrchestrationV2TurnItem[], runId: RunId) =>
  items.find(
    (
      candidate,
    ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> =>
      candidate.runId === runId &&
      candidate.type === "command_execution" &&
      candidate.input === WORKSPACE_PREPARATION_INPUT,
  );

export function preparationMatches(
  run: { readonly requestedAt: DateTime.Utc },
  item: OrchestrationV2TurnItem | undefined,
  retryStartedAt: number | undefined,
) {
  return (
    item?.startedAt != null &&
    DateTime.toEpochMillis(item.startedAt) ===
      (retryStartedAt ?? DateTime.toEpochMillis(run.requestedAt))
  );
}

// Read the committed interval from the retry receipt, never a later projection.
export function retryPreparationStart(events: readonly RecordedStoredEvent[], runId: RunId) {
  for (const { event } of events) {
    if (
      event.type === "turn-item.updated" &&
      event.payload.type === "command_execution" &&
      event.payload.runId === runId &&
      event.payload.input === WORKSPACE_PREPARATION_INPUT &&
      event.payload.status === "running" &&
      event.payload.startedAt !== null
    )
      return DateTime.toEpochMillis(event.payload.startedAt);
  }
  return undefined;
}

// A run's original task-folder progress remains identifiable even if its tracked list changes.
export const taskFolderProgressId = (runId: RunId) =>
  CommandId.make(`${runId}:task-folder:worktree`);

export const TASK_FOLDER_RECONCILIATION_MESSAGE =
  "Task folder preparation needs reconciliation before it can be retried.";

export const retryWorkspacePreparationRead =
  (commandType: string) =>
  <A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    switch (commandType) {
      case "prepared-run.progress":
      case "prepared-run.release":
      case "prepared-run.fail":
      case "prepared-run.retry":
        // Only repeat the snapshot read, before events or effects are decided.
        return read.pipe(
          Effect.retry({
            while: (cause) => findSqliteReaderAdmissionFailure(cause) !== undefined,
            times: 2,
          }),
        );
      default:
        return read;
    }
  };
