import type { ScheduledTask } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

export interface ScheduleScan {
  readonly scanTrigger: "startup" | "periodic";
  readonly pollGapMs: number | null;
}

export class CurrentScheduleScan extends Context.Reference<ScheduleScan | undefined>(
  "t3/jones/scheduledTasks/CurrentScheduleScan",
  { defaultValue: () => undefined },
) {}

const elapsed = (earlier: number, later: number) => Math.max(0, later - earlier);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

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

export interface OnceDispatchReceipt {
  readonly accepted: (
    active: Pick<ScheduledTask, "createdAt" | "nextRunAt" | "schedule">,
  ) => Effect.Effect<void>;
}

export function observeOnceDispatch<A extends { readonly dispatchFailed: boolean }, E, R>(
  scan: ScheduleScan,
  task: Pick<ScheduledTask, "id" | "createdAt" | "nextRunAt">,
  dueAtMs: number,
  detectedAtMs: number,
  dispatch: (receipt: OnceDispatchReceipt) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    const startedAtMs = yield* Clock.currentTimeMillis;
    let acceptedAtMs: number | null = null;
    return yield* dispatch({
      accepted: (active) =>
        active.schedule.type === "once" &&
        active.createdAt === task.createdAt &&
        active.nextRunAt === task.nextRunAt
          ? Effect.map(Clock.currentTimeMillis, (now) => {
              acceptedAtMs = now;
            })
          : Effect.void,
    }).pipe(
      Effect.onExit((exit) =>
        Effect.logInfo("scheduled-task.once-dispatch", {
          taskId: task.id,
          dueAt: iso(dueAtMs),
          detectedAt: iso(detectedAtMs),
          dispatchStartedAt: iso(startedAtMs),
          dispatchAcceptedAt: acceptedAtMs === null ? null : iso(acceptedAtMs),
          detectionDelayMs: elapsed(dueAtMs, detectedAtMs),
          batchWaitMs: elapsed(detectedAtMs, startedAtMs),
          dispatchLatencyMs: acceptedAtMs === null ? null : elapsed(startedAtMs, acceptedAtMs),
          ...scan,
          outcome:
            acceptedAtMs !== null
              ? "accepted"
              : exit._tag === "Success"
                ? exit.value.dispatchFailed
                  ? "failed"
                  : "skipped"
                : Cause.hasInterruptsOnly(exit.cause)
                  ? "interrupted"
                  : "failed",
        }),
      ),
    );
  });
}
