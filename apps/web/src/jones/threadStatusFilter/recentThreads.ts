import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  visiblePersonalWorkstreamId,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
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

/**
 * The open Workstream a Recent row names. Read from the saved state, so an awake thread still names
 * a snoozed Workstream it belongs to.
 */
export function recentWorkstreamName(
  state: PersonalWorkstreamsState,
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
): string | null {
  const id = visiblePersonalWorkstreamId(state, thread);
  if (id === null) return null;
  return state.workstreams.find((workstream) => workstream.id === id)?.name.trim() || null;
}
