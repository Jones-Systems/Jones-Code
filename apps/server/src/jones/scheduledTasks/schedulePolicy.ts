import type { ScheduledTask, ScheduledTaskSchedule } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";

/** A row left `running` this long with no in-process run is recovered without a restart. */
export const STALE_RUNNING_MS = 5 * 60_000;
/** How often the periodic scan looks for stale `running` rows; most ticks skip the query. */
export const STALE_RUNNING_SWEEP_MS = 60_000;
/** A one-time task whose pre-dispatch checks failed is tried again after this long. */
export const PRE_DISPATCH_RETRY_MS = 60_000;

/**
 * One timed occurrence is one command: a replay of the same due time (for example after an
 * update fence refused it) reuses the command and message ids instead of dispatching twice.
 * Manual runs and webhook deliveries keep their own unique ids.
 */
export const scheduledOccurrenceKey = (taskId: ScheduledTask["id"], dueAtMs: number): string =>
  `${taskId}:due:${dueAtMs}`;

const describeDuration = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 90) return `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} minutes`;
  return `${Math.round(minutes / 60)} hours`;
};

/**
 * Says how late the run was found, not why: the server may have been busy or asleep, and a
 * run can be late with the server up the whole time.
 */
export const missedFixedTimeMessage = (dueAtMs: number, nowMs: number, graceMs: number): string =>
  `Missed a scheduled run: it was ${describeDuration(nowMs - dueAtMs)} past its ${DateTime.formatIso(
    DateTime.makeUnsafe(dueAtMs),
  )} start time when it was due to be dispatched, beyond the ${describeDuration(graceMs)} allowed.`;

/**
 * Next attempt for an occurrence that failed before it was dispatched. A one-time task has no
 * later occurrence, so it is retried shortly; a recurring task waits for its normal next run
 * (`normalNext`), which also keeps a persistent refusal from retrying on every scan.
 */
export const preDispatchRetryAt = (
  schedule: ScheduledTaskSchedule,
  nowMs: number,
  normalNext: string | null,
): string | null =>
  schedule.type === "once"
    ? DateTime.formatIso(DateTime.makeUnsafe(nowMs + PRE_DISPATCH_RETRY_MS))
    : normalNext;

/** A `running` row last started at or before this is too old to still be starting. */
export const staleRunningCutoffIso = (nowMs: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(nowMs - STALE_RUNNING_MS));
