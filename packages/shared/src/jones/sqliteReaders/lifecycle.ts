// oxlint-disable-next-line effecttsgo/node-builtin-import -- This native Promise boundary bounds termination with a cleanup-owned real-time deadline.
import * as NodeTimers from "node:timers";

import type * as NodeWorkerThreads from "node:worker_threads";

/**
 * Starts one termination. `bounded` settles within the deadline; `completion` settles only when
 * termination itself does. Either is true only when `terminate()` fulfilled: a timeout is
 * uncertainty, and an "exit" event after a rejected termination is not proof either.
 */
export const beginReaderWorkerRetirement = (
  worker: NodeWorkerThreads.Worker,
  timeoutMs = 10_000,
): { readonly bounded: Promise<boolean>; readonly completion: Promise<boolean> } => {
  let completion: Promise<boolean>;
  try {
    completion = worker.terminate().then(
      () => true,
      () => false,
    );
  } catch {
    completion = Promise.resolve(false);
  }
  let timer: ReturnType<typeof NodeTimers.setTimeout> | undefined;
  const bounded = Promise.race([
    completion,
    new Promise<false>((resolve) => {
      // oxlint-disable-next-line effecttsgo/global-timers -- Worker termination must time out independently of any caller fiber or Effect test clock; finally clears this timer.
      timer = NodeTimers.setTimeout(() => resolve(false), timeoutMs);
    }),
  ]).finally(() => {
    NodeTimers.clearTimeout(timer);
  });
  return { bounded, completion };
};

/** A timeout is uncertainty, never permission to replace a native connection. */
export const retireReaderWorker = (
  worker: NodeWorkerThreads.Worker,
  timeoutMs = 10_000,
): Promise<boolean> => beginReaderWorkerRetirement(worker, timeoutMs).bounded;
