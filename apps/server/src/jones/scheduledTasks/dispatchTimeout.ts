import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A timed run that has not been dispatched this long after it started is abandoned. */
export const SCHEDULED_DISPATCH_TIMEOUT_MS = 90_000;

/**
 * Where a scheduled run was when it stopped making progress. The first two run before the row
 * is marked running; `worktree-restore` and `dispatch` are the bound-thread send, and
 * `thread-launch` the new-thread launch.
 */
const DISPATCH_STAGES = [
  "queued-wake",
  "mark-running",
  "worktree-restore",
  "thread-launch",
  "dispatch",
  "record",
] as const;
export type DispatchStage = (typeof DISPATCH_STAGES)[number];

export class ScheduledDispatchTimeout extends Schema.TaggedError<ScheduledDispatchTimeout>()(
  "ScheduledDispatchTimeout",
  { stage: Schema.Literals(DISPATCH_STAGES), timeoutMs: Schema.Number },
) {
  override get message(): string {
    return `The scheduled run was not dispatched within ${Math.round(this.timeoutMs / 1_000)} seconds (stopped at ${this.stage}).`;
  }
}
export const isScheduledDispatchTimeout = Schema.is(ScheduledDispatchTimeout);

export interface DispatchStageTracker {
  readonly current: Effect.Effect<DispatchStage>;
  readonly mark: (stage: DispatchStage) => Effect.Effect<void>;
}

export const makeStageTracker = (initial: DispatchStage = "queued-wake"): DispatchStageTracker => {
  let stage = initial;
  return {
    current: Effect.sync(() => stage),
    mark: (next) =>
      Effect.sync(() => {
        stage = next;
      }),
  };
};

/**
 * Lets the send path report progress to the scheduled run that called it, without the send
 * path knowing about scheduled runs. Outside a scheduled run it does nothing.
 */
class DispatchStageSink extends Context.Reference<(stage: DispatchStage) => Effect.Effect<void>>(
  "t3/jones/scheduledTasks/DispatchStageSink",
  { defaultValue: () => () => Effect.void },
) {}

export const markDispatchStage = (stage: DispatchStage) =>
  Effect.flatMap(DispatchStageSink, (mark) => mark(stage));

/**
 * Bounds one scheduled run by the Effect clock and names the stage it was in when the bound
 * hit. The source is interrupted, so its own failure handling still runs.
 */
export const withDispatchTimeout = <A, E, R>(
  tracker: DispatchStageTracker,
  effect: Effect.Effect<A, E, R>,
  timeoutMs: number = SCHEDULED_DISPATCH_TIMEOUT_MS,
): Effect.Effect<A, E | ScheduledDispatchTimeout, R> =>
  effect.pipe(
    Effect.provideService(DispatchStageSink, tracker.mark),
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        Effect.flatMap(tracker.current, (stage) =>
          Effect.fail(new ScheduledDispatchTimeout({ stage, timeoutMs })),
        ),
    }),
  );
