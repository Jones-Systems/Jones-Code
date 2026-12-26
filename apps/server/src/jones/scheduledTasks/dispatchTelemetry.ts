import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  isScheduledDispatchTimeout,
  makeStageTracker,
  type DispatchStageTracker,
} from "./dispatchTimeout.ts";

export interface ScheduleScan {
  readonly scanTrigger: "startup" | "periodic" | "clock-jump";
  readonly pollGapMs: number | null;
}

export class CurrentScheduleScan extends Context.Reference<ScheduleScan | undefined>(
  "t3/jones/scheduledTasks/CurrentScheduleScan",
  { defaultValue: () => undefined },
) {}

const elapsed = (earlier: number, later: number) => Math.max(0, later - earlier);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
/** A due task that waited this long behind other dispatches for a permit is worth a warning. */
const DISPATCH_WAIT_WARNING_MS = 5_000;

/** Measure actual scans of this source, including gaps while its prior batch is busy. */
export function makeScheduleScanClock() {
  let previous: number | undefined;
  return (scanTrigger: ScheduleScan["scanTrigger"]) =>
    Effect.map(Clock.currentTimeMillis, (now): ScheduleScan => {
      const pollGapMs = previous === undefined ? null : elapsed(previous, now);
      previous = now;
      return { scanTrigger, pollGapMs };
    });
}

export interface DispatchReceipt {
  /** Where the run is, so a timeout or a failure names the stage it stopped in. */
  readonly stage: DispatchStageTracker;
  /** The dispatch was accepted for the occurrence this observation started with. */
  readonly accepted: (
    active: Pick<ScheduledTask, "createdAt" | "nextRunAt" | "schedule">,
  ) => Effect.Effect<void>;
}

export type DispatchOutcome =
  | "accepted"
  | "deferred"
  | "failed"
  | "interrupted"
  | "skipped"
  | "timeout";

/**
 * Logs one timed occurrence of any schedule type from detection to settlement: how late it was
 * found (`detectionDelayMs`), how long it queued behind other dispatches (`batchWaitMs`), and
 * how long the dispatch took to be accepted (`dispatchLatencyMs`), with the stage a failure or
 * timeout stopped in.
 */
export const observeScheduledDispatch = Effect.fn("ScheduledTaskService.observeScheduledDispatch")(
  function* <A extends { readonly dispatchFailed: boolean; readonly deferred?: boolean }, E, R>(
    scan: ScheduleScan,
    task: Pick<ScheduledTask, "id" | "createdAt" | "nextRunAt" | "schedule">,
    dueAtMs: number,
    detectedAtMs: number,
    dispatch: (receipt: DispatchReceipt) => Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E, R> {
    const startedAtMs = yield* Clock.currentTimeMillis;
    const stage = makeStageTracker();
    const batchWaitMs = elapsed(detectedAtMs, startedAtMs);
    yield* Effect.logDebug("scheduled-task.dispatch-start", {
      taskId: task.id,
      scheduleType: task.schedule.type,
      detectionDelayMs: elapsed(dueAtMs, detectedAtMs),
      batchWaitMs,
      ...scan,
    });
    if (batchWaitMs >= DISPATCH_WAIT_WARNING_MS) {
      yield* Effect.logWarning("scheduled-task.dispatch-waited", {
        taskId: task.id,
        scheduleType: task.schedule.type,
        batchWaitMs,
        ...scan,
      });
    }
    let acceptedAtMs: number | null = null;
    return yield* dispatch({
      stage,
      accepted: (active) =>
        active.schedule.type === task.schedule.type &&
        active.createdAt === task.createdAt &&
        active.nextRunAt === task.nextRunAt
          ? Effect.map(Clock.currentTimeMillis, (now) => {
              acceptedAtMs = now;
            })
          : Effect.void,
    }).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const settledAtMs = yield* Clock.currentTimeMillis;
          const finalStage = yield* stage.current;
          const timedOut =
            exit._tag === "Failure" && isScheduledDispatchTimeout(Cause.squash(exit.cause));
          const outcome: DispatchOutcome =
            acceptedAtMs !== null
              ? "accepted"
              : timedOut
                ? "timeout"
                : exit._tag === "Success"
                  ? exit.value.deferred === true
                    ? "deferred"
                    : exit.value.dispatchFailed
                      ? "failed"
                      : "skipped"
                  : Cause.hasInterruptsOnly(exit.cause)
                    ? "interrupted"
                    : "failed";
          const fields = {
            taskId: task.id,
            scheduleType: task.schedule.type,
            dueAt: iso(dueAtMs),
            detectedAt: iso(detectedAtMs),
            dispatchStartedAt: iso(startedAtMs),
            dispatchAcceptedAt: acceptedAtMs === null ? null : iso(acceptedAtMs),
            detectionDelayMs: elapsed(dueAtMs, detectedAtMs),
            batchWaitMs,
            dispatchLatencyMs: acceptedAtMs === null ? null : elapsed(startedAtMs, acceptedAtMs),
            settledAfterMs: elapsed(startedAtMs, settledAtMs),
            ...scan,
            outcome,
            // Only a run that did not complete has a stage worth naming.
            stage: outcome === "accepted" || outcome === "skipped" ? null : finalStage,
          };
          yield* outcome === "timeout" || outcome === "failed"
            ? Effect.logWarning("scheduled-task.dispatch", fields)
            : Effect.logInfo("scheduled-task.dispatch", fields);
        }),
      ),
    );
  },
);
