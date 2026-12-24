import {
  buildThreadListRowItems as buildSharedThreadListRowItems,
  resolveThreadListRowStatus as resolveSharedThreadListRowStatus,
  resolveThreadListStatus as resolveSharedThreadListStatus,
  threadListRowsAreEqual as sharedThreadListRowsAreEqual,
  type ThreadListPendingTask,
  type ThreadListRowItem as SharedThreadListRowItem,
  type ThreadListStatus,
  type ThreadListThreadRow as SharedThreadListThreadRow,
} from "@t3tools/client-runtime/state/thread-list";
import type {
  ThreadListRowStatusInput,
  ThreadListStatusInput,
} from "@t3tools/client-runtime/state/thread-status";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/jones/threadAttention";

import type { PendingNewTask } from "../../state/use-pending-new-tasks";

export interface ThreadListThreadRow extends SharedThreadListThreadRow {
  readonly inWorkingShelf?: true;
  readonly secondaryWorkstreamLabel?: string;
}

export interface ThreadListWorkstreamListItem {
  readonly type: "list-workstream";
  readonly key: string;
  readonly groupKey: string;
  readonly name: string;
  readonly color: string;
  readonly borderColor?: string;
  readonly count: number;
  readonly expanded: boolean;
}

export type ThreadListRowItem<P extends ThreadListPendingTask = PendingNewTask> =
  | ThreadListWorkstreamListItem
  | ThreadListThreadRow
  | Exclude<SharedThreadListRowItem<P>, SharedThreadListThreadRow>;

/**
 * An idle runtime reads as waiting only while background work holds the completion.
 * Without that hold it resolves as though it had no runtime, so the remote-working, failed and
 * ready checks decide.
 */
function withoutIdleWaiting<T extends ThreadListStatusInput>(thread: T): T {
  return thread.runtime?.status === "idle" &&
    !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
    ? { ...thread, runtime: null }
    : thread;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  return resolveSharedThreadListStatus(withoutIdleWaiting(thread));
}

export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  return resolveSharedThreadListRowStatus(withoutIdleWaiting(thread));
}

export function threadListRowsAreEqual<P extends ThreadListPendingTask>(
  previous: ThreadListRowItem<P>,
  item: ThreadListRowItem<P>,
): boolean {
  if (previous.type === "list-workstream" || item.type === "list-workstream") {
    return (
      previous.type === "list-workstream" &&
      item.type === "list-workstream" &&
      previous.key === item.key &&
      previous.groupKey === item.groupKey &&
      previous.name === item.name &&
      previous.color === item.color &&
      previous.borderColor === item.borderColor &&
      previous.count === item.count &&
      previous.expanded === item.expanded
    );
  }
  if (previous.type === "list-thread" && item.type === "list-thread") {
    return (
      previous.inWorkingShelf === item.inWorkingShelf &&
      previous.secondaryWorkstreamLabel === item.secondaryWorkstreamLabel &&
      sharedThreadListRowsAreEqual<P>(previous, item)
    );
  }
  return sharedThreadListRowsAreEqual<P>(previous, item);
}

/** The shared rows, with those listed under the Working shelf marked. */
export function buildThreadListRowItems<P extends ThreadListPendingTask>(
  input: Omit<Parameters<typeof buildSharedThreadListRowItems>[0], "pendingTasks"> & {
    readonly pendingTasks: ReadonlyArray<P>;
  },
): ThreadListRowItem<P>[] {
  let inWorkingShelf = false;
  return buildSharedThreadListRowItems<P>(input).map((row): ThreadListRowItem<P> => {
    if (row.type === "list-working-shelf") inWorkingShelf = true;
    else if (row.type === "list-snoozed-shelf" || row.type === "list-settled-shelf") {
      inWorkingShelf = false;
    }
    return inWorkingShelf && row.type === "list-thread" ? { ...row, inWorkingShelf: true } : row;
  });
}
