import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

export const queuedWakeSkipReason =
  "Skipped scheduled wake: this task already has a queued run in the target thread.";

export const awaitingWakeSkipReason =
  "Skipped scheduled wake: the previous occurrence is still awaiting background work.";

export const unreadSteerSkipReason =
  "Skipped scheduled wake: the previous occurrence's steer is still unread.";

export const steeredWakeSkipReason =
  "Skipped scheduled wake: the queued previous occurrence was steered into the running turn.";

// Called inside the scheduler's per-task reservation; only queued intent suppresses another
// fire. A fresh-session task also waits on background work, which would resume beside the next
// occurrence. A queued occurrence names its oldest queued run and message, so a steering task
// sends that copy instead of adding a second one.
export const readQueuedWake = Effect.fn("JonesScheduledTasks.readQueuedWake")(function* (
  taskId: ScheduledTask["id"],
  threadId: ThreadId,
  freshSession = false,
) {
  const management = yield* ThreadManagementService.ThreadManagementService;
  // Read queued and awaiting runs by status or id, so a long-lived task thread never loads
  // its whole run history.
  const { runs: queuedRuns, providerThreads } = freshSession
    ? yield* management.getThreadRecords(threadId, ["runs", "providerThreads"], {
        runStatuses: ["queued"],
        providerThreadsWithPendingBackgroundTasksOnly: true,
      })
    : {
        ...(yield* management.getThreadRecords(threadId, ["runs"], {
          runStatuses: ["queued"],
        })),
        providerThreads: [],
      };
  const queued = queuedRuns.filter((run) => run.status === "queued");
  const awaitingRunIds = new Set(
    freshSession
      ? providerThreads.flatMap((providerThread) =>
          (providerThread.pendingBackgroundTasks ?? []).flatMap((task) =>
            task.runId !== undefined && backgroundWorkHoldsCompletion([task]) ? [task.runId] : [],
          ),
        )
      : [],
  );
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
  const taskMessages = new Map(
    messages
      .filter((message) => message.scheduledTaskId === taskId)
      .map((message) => [message.id, message] as const),
  );
  const occurrences = queued
    .filter((run) => taskMessages.has(run.userMessageId))
    .toSorted((left, right) => left.ordinal - right.ordinal);
  const [firstQueued] = occurrences;
  const message = firstQueued && taskMessages.get(firstQueued.userMessageId);
  return occurrences.some((run) => run.queueHeld === true)
    ? { state: "held" as const }
    : firstQueued !== undefined && message !== undefined
      ? { state: "queued" as const, runId: firstQueued.id, message }
      : awaiting.some((run) => taskMessages.has(run.userMessageId))
        ? { state: "awaiting" as const }
        : null;
});
