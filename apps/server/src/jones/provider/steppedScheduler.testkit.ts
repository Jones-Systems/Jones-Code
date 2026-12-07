import type * as Scheduler from "effect/Scheduler";

// A runaway fiber must fail the test instead of hanging it.
const MAX_SLICES = 100_000;

/**
 * A scheduler that lets a test run fibers one slice at a time. Every fiber that adopts it yields
 * before each operation and waits in one queue, so a test can interrupt it between any two
 * operations deterministically, without timers or real time.
 */
export const makeSteppedScheduler = () => {
  const queue: Array<() => void> = [];
  const runSlice = () => {
    const slice = queue.shift();
    slice?.();
    return slice !== undefined;
  };
  const dispatcher: Scheduler.SchedulerDispatcher = {
    scheduleTask: (task) => {
      queue.push(task);
    },
    flush: () => {
      for (let slices = 0; queue.length > 0; slices++) {
        if (slices >= MAX_SLICES) throw new Error("A stepped fiber did not settle");
        runSlice();
      }
    },
  };
  const scheduler: Scheduler.Scheduler = {
    executionMode: "async",
    shouldYield: () => true,
    makeDispatcher: () => dispatcher,
  };
  return {
    scheduler,
    /** Runs the oldest queued slice; false when nothing is queued. */
    step: runSlice,
    /** Runs queued slices, including those they queue, until none remain. */
    drain: () => dispatcher.flush(),
  };
};
