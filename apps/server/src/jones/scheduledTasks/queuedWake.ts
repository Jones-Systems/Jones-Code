import type { RunId, ScheduledTask, ThreadId } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

export const queuedWakeSkipReason =
  "Skipped scheduled wake: this task already has a queued run in the target thread.";

export const awaitingWakeSkipReason =
  "Skipped scheduled wake: the previous occurrence is still awaiting background work.";

// Called inside the scheduler's per-task reservation; only queued intent suppresses
// another timer fire. Running or waiting provider work still permits one wake, except in a
// fresh-session task: it leaves the previous session alive, so an occurrence still waiting
// on its background work would resume beside the next one.
export const readQueuedWake = Effect.fn("JonesScheduledTasks.readQueuedWake")(function* (
  taskId: ScheduledTask["id"],
  threadId: ThreadId,
  freshSession = false,
) {
  const management = yield* ThreadManagementService.ThreadManagementService;
  // Read queued and awaiting runs by status or id, so a long-lived task thread never loads
  // its whole run history.
  const { runs: queuedRuns } = yield* management.getThreadRecords(threadId, ["runs"], {
    runStatuses: ["queued"],
  });
  const queued = queuedRuns.filter((run) => run.status === "queued");
  const awaitingRunIds = new Set<RunId>();
  if (freshSession) {
    const { providerThreads } = yield* management.getThreadRecords(threadId, ["providerThreads"]);
    for (const providerThread of providerThreads) {
      for (const task of providerThread.pendingBackgroundTasks ?? []) {
        if (task.runId !== undefined && backgroundWorkHoldsCompletion([task])) {
          awaitingRunIds.add(task.runId);
        }
      }
    }
  }
  // A run awaiting background work has usually ended its turn, so the queued read above
  // never holds it.
  const awaiting =
    awaitingRunIds.size === 0
      ? []
      : (yield* management.getThreadRecords(threadId, ["runs"], {
          runIds: [...awaitingRunIds],
        })).runs.filter((run) => awaitingRunIds.has(run.id));
  if (queued.length === 0 && awaiting.length === 0) return null;
  const { messages } = yield* management.getThreadRecords(threadId, ["messages"], {
    messageIds: [...new Set([...queued, ...awaiting].map((run) => run.userMessageId))],
  });
  const scheduled = new Set(
    messages.filter((message) => message.scheduledTaskId === taskId).map((message) => message.id),
  );
  const matching = queued.filter((run) => scheduled.has(run.userMessageId));
  return matching.some((run) => run.queueHeld === true)
    ? "held"
    : matching.length > 0
      ? "queued"
      : awaiting.some((run) => scheduled.has(run.userMessageId))
        ? "awaiting"
        : null;
});
