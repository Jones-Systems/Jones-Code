import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

/**
 * The Recent view's roster: every unsettled, awake thread in one list, by the user's own latest
 * message. Pins, Workstreams and the Working shelf place nothing here.
 */
export function recentThreadRoster(partition: {
  readonly pinnedThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly workingThreads: readonly EnvironmentThreadShell[];
}) {
  return {
    pinnedThreads: [],
    activeThreads: sortThreads(
      [...partition.pinnedThreads, ...partition.activeThreads, ...partition.workingThreads],
      "updated_at",
    ),
    workingThreads: [],
  };
}
