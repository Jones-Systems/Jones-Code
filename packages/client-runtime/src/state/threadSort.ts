import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SidebarProjectSortOrder, SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  groupMemberKeys,
  toSortableTimestamp,
  type GroupedOrderRow,
} from "@t3tools/shared/jones/pinOrder";
import { LEADING_ORDER_TIER } from "@t3tools/shared/pinOrderKey";

export { generateSpreadPinOrderKeys, pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";

export interface ThreadSortInput {
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly latestUserMessageAt?: string | null;
  readonly latestUserAuthoredMessageAt?: string | null;
  readonly messages?: ReadonlyArray<{
    readonly createdAt: string;
    readonly role: string;
  }>;
}

export type SettledThreadTimestampInput = Pick<
  EnvironmentThreadShell,
  "settledAt" | "latestUserMessageAt" | "latestRun" | "updatedAt"
>;

function maxTimestampMs(current: number, iso: string | null | undefined): number {
  if (iso == null) return current;
  const parsed = toSortableTimestamp(iso);
  return parsed !== null && parsed > current ? parsed : current;
}

function resolveThreadActivityTimestampMs(
  thread: Pick<EnvironmentThreadShell, "latestUserMessageAt" | "latestRun" | "updatedAt">,
): number {
  let latestMs = maxTimestampMs(Number.NEGATIVE_INFINITY, thread.latestUserMessageAt);
  const run = thread.latestRun;
  if (run != null) {
    latestMs = maxTimestampMs(latestMs, run.requestedAt);
    latestMs = maxTimestampMs(latestMs, run.startedAt);
    latestMs = maxTimestampMs(latestMs, run.completedAt);
  }
  if (latestMs !== Number.NEGATIVE_INFINITY) return latestMs;
  return toSortableTimestamp(thread.updatedAt) ?? 0;
}

export function resolveSettledThreadTimestamp(thread: SettledThreadTimestampInput): string | null {
  if (thread.settledAt != null && toSortableTimestamp(thread.settledAt) !== null) {
    return thread.settledAt;
  }
  return resolveThreadActivityTimestamp(thread);
}

export function resolveThreadActivityTimestamp(
  thread: Pick<EnvironmentThreadShell, "latestUserMessageAt" | "latestRun" | "updatedAt">,
): string | null {
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of [
    thread.latestUserMessageAt,
    thread.latestRun?.requestedAt,
    thread.latestRun?.startedAt,
    thread.latestRun?.completedAt,
  ]) {
    const parsed = toSortableTimestamp(candidate ?? undefined);
    if (candidate != null && parsed !== null && parsed > latestMs) {
      latest = candidate;
      latestMs = parsed;
    }
  }
  if (latest !== null) return latest;
  return toSortableTimestamp(thread.updatedAt) === null ? null : thread.updatedAt;
}

export function sortSettledThreads<T extends SettledThreadTimestampInput & { readonly id: string }>(
  threads: readonly T[],
): T[] {
  const len = threads.length;
  if (len < 2) return [...threads];
  const decorated = new Array<{ readonly thread: T; readonly timestampMs: number }>(len);
  for (let i = 0; i < len; i += 1) {
    const thread = threads[i]!;
    let timestampMs: number;
    if (thread.settledAt != null) {
      const settledMs = toSortableTimestamp(thread.settledAt);
      timestampMs = settledMs !== null ? settledMs : resolveThreadActivityTimestampMs(thread);
    } else {
      timestampMs = resolveThreadActivityTimestampMs(thread);
    }
    decorated[i] = { thread, timestampMs };
  }
  decorated.sort(
    (left, right) =>
      right.timestampMs - left.timestampMs ||
      // Plain order, as the server pages ties (ids mix upper and lower case).
      (left.thread.id < right.thread.id ? -1 : left.thread.id > right.thread.id ? 1 : 0),
  );
  const result = new Array<T>(len);
  for (let i = 0; i < len; i += 1) {
    result[i] = decorated[i]!.thread;
  }
  return result;
}

function getFirstSortableTimestamp(...values: Array<string | null | undefined>): number | null {
  for (const value of values) {
    const timestamp = toSortableTimestamp(value ?? undefined);
    if (timestamp !== null) {
      return timestamp;
    }
  }

  return null;
}

function getLatestUserMessageTimestamp(thread: ThreadSortInput): number {
  // Agents also post in the user role; only what the user wrote counts. A thread
  // the user never wrote in counts from its creation; older servers omit the field.
  if (thread.latestUserAuthoredMessageAt !== undefined) {
    return (
      getFirstSortableTimestamp(
        thread.latestUserAuthoredMessageAt,
        thread.createdAt,
        thread.updatedAt,
      ) ?? Number.NEGATIVE_INFINITY
    );
  }

  if (thread.latestUserMessageAt) {
    const latestUserMessageTimestamp = toSortableTimestamp(thread.latestUserMessageAt);
    if (latestUserMessageTimestamp !== null) {
      return latestUserMessageTimestamp;
    }
  }

  let latestUserMessageTimestamp: number | null = null;

  for (const message of thread.messages ?? []) {
    if (message.role !== "user") continue;
    const messageTimestamp = toSortableTimestamp(message.createdAt);
    if (messageTimestamp === null) continue;
    latestUserMessageTimestamp =
      latestUserMessageTimestamp === null
        ? messageTimestamp
        : Math.max(latestUserMessageTimestamp, messageTimestamp);
  }

  if (latestUserMessageTimestamp !== null) {
    return latestUserMessageTimestamp;
  }

  return getFirstSortableTimestamp(thread.updatedAt, thread.createdAt) ?? Number.NEGATIVE_INFINITY;
}

export function getThreadSortTimestamp(
  thread: ThreadSortInput,
  sortOrder: SidebarThreadSortOrder | Exclude<SidebarProjectSortOrder, "manual">,
): number {
  if (sortOrder === "created_at") {
    return (
      getFirstSortableTimestamp(thread.createdAt, thread.updatedAt) ?? Number.NEGATIVE_INFINITY
    );
  }
  return getLatestUserMessageTimestamp(thread);
}

export function activeThreadAnchorTimestampMs(thread: {
  readonly createdAt: string;
  readonly unsettledAt?: string | null | undefined;
}): number {
  return Math.max(
    toSortableTimestamp(thread.createdAt) ?? 0,
    toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
  );
}

export function sortThreads<T extends { readonly id: string } & ThreadSortInput>(
  threads: readonly T[],
  sortOrder: SidebarThreadSortOrder,
): T[] {
  if (threads.length < 2) return [...threads];
  return threads
    .map((thread) => ({ thread, timestamp: getThreadSortTimestamp(thread, sortOrder) }))
    .sort(
      (left, right) =>
        right.timestamp - left.timestamp ||
        (left.thread.id < right.thread.id ? 1 : left.thread.id > right.thread.id ? -1 : 0),
    )
    .map(({ thread }) => thread);
}

export function getLatestThreadForProject<
  T extends {
    readonly id: string;
    readonly projectId: ProjectId;
    readonly archivedAt: string | null;
  } & ThreadSortInput,
>(threads: readonly T[], projectId: ProjectId, sortOrder: SidebarThreadSortOrder): T | null {
  let latest: T | null = null;
  let latestTimestamp = Number.NEGATIVE_INFINITY;
  for (const thread of threads) {
    if (thread.projectId !== projectId || thread.archivedAt !== null) continue;
    const timestamp = getThreadSortTimestamp(thread, sortOrder);
    if (
      latest === null ||
      timestamp > latestTimestamp ||
      (timestamp === latestTimestamp && thread.id > latest.id)
    ) {
      latest = thread;
      latestTimestamp = timestamp;
    }
  }
  return latest;
}

// Jones: the pinned-order and group-placement helpers live in @t3tools/shared so the
// server's MCP pin placement plans keys exactly as the sidebars do.
export {
  bottomOfPinnedRunOrderKey,
  planPinnedReorder,
  sortPinnedThreadsByOrderKey,
  toSortableTimestamp,
} from "@t3tools/shared/jones/pinOrder";

const IMPLIED_KEY_WIDTH = 10;
const IMPLIED_KEY_MAX_MS = 26 ** IMPLIED_KEY_WIDTH - 1;

/**
 * Sort key for the Active section. A thread nobody arranged takes an implied key from its
 * anchor time, newest first, in a tier ahead of every arranged key. A move then only writes
 * the moved thread, even beside threads whose server is offline.
 */
export function activeThreadSortKey(thread: {
  readonly createdAt: string;
  readonly unsettledAt?: string | null | undefined;
  readonly activeOrderKey?: string | null | undefined;
}): string {
  if (thread.activeOrderKey != null) return thread.activeOrderKey;
  return activeOrderKeyAt(activeThreadAnchorTimestampMs(thread));
}

export function activeOrderKeyAt(timestamp: number): string {
  let value = IMPLIED_KEY_MAX_MS - Math.min(Math.max(timestamp, 0), IMPLIED_KEY_MAX_MS);
  const c9 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c8 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c7 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c6 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c5 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c4 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c3 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c2 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c1 = 97 + (value % 26);
  value = Math.floor(value / 26);
  const c0 = 97 + (value % 26);
  // A trailing "a" leaves no room to place a thread directly above this one.
  return `${LEADING_ORDER_TIER}${String.fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9)}n`;
}

type ActiveOrderRow = GroupedOrderRow & {
  readonly unsettledAt?: string | null | undefined;
  readonly activeOrderKey?: string | null | undefined;
  readonly activeOrderAt?: string | null | undefined;
};

/** How a shelf mode places Active threads. */
export interface ActiveOrder<T> {
  /** The sort key of an ungrouped thread. */
  readonly key: (thread: T) => string;
  /** The place a user gave this thread, or null when none still holds at `since`. */
  readonly arrangedKey: (thread: T, since: number) => string | null;
  /** When a group's first thread last returned, as seen when its group formed at `formedAt`. */
  readonly originAt?: (thread: T, formedAt: number) => number;
}

const ACTIVE_ORDER: ActiveOrder<ActiveOrderRow> = {
  key: activeThreadSortKey,
  arrangedKey: (thread) => thread.activeOrderKey ?? null,
};

/**
 * Sort keys for the Active section. A group sits at its first thread's place and does not follow
 * its members' runs, or move when a member joins. Drop and move planners read these keys so that
 * they match the listed order. `context` adds the visible threads of other sections, so a member
 * that settles or snoozes still holds the group's place.
 */
export function activeSortKeys<T extends ActiveOrderRow>(
  threads: readonly T[],
  order: ActiveOrder<T> = ACTIVE_ORDER,
  context: readonly T[] = threads,
): Map<T, string> {
  // A first thread's return before its group formed supersedes a move saved before that return.
  const placedAt = (thread: T, formedAt?: number) =>
    Math.max(
      activeThreadAnchorTimestampMs(thread),
      formedAt === undefined ? 0 : (order.originAt?.(thread, formedAt) ?? 0),
    );
  const arranged = (thread: T, formedAt?: number) =>
    order.arrangedKey(thread, placedAt(thread, formedAt));
  const memberKeys = groupMemberKeys(
    threads,
    context,
    arranged,
    (thread, formedAt) =>
      arranged(thread, formedAt) ?? activeOrderKeyAt(placedAt(thread, formedAt)),
    // A key saved without a time came from before stamps; treat it as older than every member.
    (thread) => toSortableTimestamp(thread.activeOrderAt ?? undefined) ?? -Infinity,
  );
  const result = new Map<T, string>();
  for (const thread of threads) {
    result.set(thread, memberKeys.get(thread) ?? order.key(thread));
  }
  return result;
}

export function sortActiveThreadsByOrderKey<T extends ActiveOrderRow>(
  threads: readonly T[],
  order?: ActiveOrder<T>,
  context?: readonly T[],
): T[] {
  if (threads.length < 2) return [...threads];
  const keys = activeSortKeys(threads, order, context);
  return [...threads].sort((left, right) => {
    const leftKey = keys.get(left)!;
    const rightKey = keys.get(right)!;
    return (
      (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0) ||
      left.id.localeCompare(right.id) ||
      (left.environmentId ?? "").localeCompare(right.environmentId ?? "")
    );
  });
}
