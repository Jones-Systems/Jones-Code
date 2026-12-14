// oxlint-disable-next-line effecttsgo/node-builtin-import -- This native Promise boundary bounds termination with a cleanup-owned real-time deadline.
import * as NodeTimers from "node:timers";

import type * as NodeWorkerThreads from "node:worker_threads";

/** A timeout is uncertainty, never permission to replace a native connection. */
export const retireReaderWorker = async (
  worker: NodeWorkerThreads.Worker,
  timeoutMs = 10_000,
): Promise<boolean> => {
  let timer: ReturnType<typeof NodeTimers.setTimeout> | undefined;
  try {
    return await Promise.race([
      worker.terminate().then(
        () => true,
        () => false,
      ),
      new Promise<false>((resolve) => {
        // oxlint-disable-next-line effecttsgo/global-timers -- Worker termination must time out independently of any caller fiber or Effect test clock; finally clears this timer.
        timer = NodeTimers.setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    NodeTimers.clearTimeout(timer);
  }
};
