import { resolveNavigationAttentionPill as resolveThreadStatusPill } from "./attention";
import * as DateTime from "effect/DateTime";
import {
  effectiveSnoozed,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type { ClientSettings } from "@t3tools/contracts/settings";
import type { SidebarThreadSummary } from "../../types";
import {
  hasUnseenCompletion,
  resolveSidebarThreadStatus,
  resolveSidebarV2TopStatus,
} from "../../components/Sidebar.logic";

type ThreadStatus = "working" | "input" | "done";
export type ThreadStatusFilter = "all" | ThreadStatus | "hide-working" | "pinned" | "recent";
export type ThreadStatusCounts = Record<ThreadStatus, number>;
export type StatusThread = Parameters<typeof resolveThreadStatusPill>[0]["thread"] & {
  latestUserMessageAt?: string | null | undefined;
  pinnedAt?: string | null | undefined;
  source?: SidebarThreadSummary["source"] | undefined;
} & Pick<SidebarThreadSummary, "settledOverride"> &
  Pick<ThreadSnoozeShell, "snoozedAt" | "snoozedUntil" | "pendingUserInputAt">;
export type ThreadActivityWindow = Pick<
  ClientSettings,
  "threadActivityWindowEnabled" | "threadActivityWindowAmount" | "threadActivityWindowUnit"
>;

const unitMilliseconds = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
  weeks: 604_800_000,
};

export function threadActivityWindowMs(window: ThreadActivityWindow): number {
  return window.threadActivityWindowAmount * unitMilliseconds[window.threadActivityWindowUnit];
}

export function threadIsInActivityWindow(
  thread: StatusThread,
  window: ThreadActivityWindow,
  now: number,
): boolean {
  if (!window.threadActivityWindowEnabled) return true;
  // Old servers synthesize completedAt from updatedAt, which also changes for metadata edits.
  const completedAt = thread.source?.latestRunCompletedAt;
  const completedMs = completedAt == null ? NaN : DateTime.toEpochMillis(completedAt);
  const timestamps = [
    thread.latestUserMessageAt,
    thread.latestRun?.requestedAt,
    thread.latestRun?.startedAt,
  ]
    .map((value) => Date.parse(value ?? ""))
    .filter(Number.isFinite);
  if (Number.isFinite(completedMs)) timestamps.push(completedMs);
  return timestamps.length > 0 && Math.max(...timestamps) >= now - threadActivityWindowMs(window);
}

export function nextThreadStatusFilter(filter: ThreadStatusFilter): ThreadStatusFilter {
  switch (filter) {
    case "all":
      return "working";
    case "working":
      return "input";
    case "input":
      return "done";
    case "done":
    case "hide-working":
    case "pinned":
    case "recent":
      return "all";
  }
}

export function classifyThreadStatus(
  thread: StatusThread,
  layout: "current" | "legacy",
  isWoke = false,
  activityWindow?: ThreadActivityWindow,
  now = Date.now(),
): ThreadStatus | null {
  if (thread.settledOverride === "settled") return null;
  if (
    effectiveSnoozed(
      {
        ...thread,
        source: { pendingRuntimeRequest: thread.source?.pendingRuntimeRequest ?? null },
        latestUserMessageAt: thread.latestUserMessageAt ?? null,
        pendingGuestMessageCount: thread.pendingGuestMessageCount ?? 0,
      },
      { now: new Date(now).toISOString() },
    )
  )
    return null;
  if (activityWindow?.threadActivityWindowEnabled) {
    if (!threadIsInActivityWindow(thread, activityWindow, now)) return null;
    const status = resolveSidebarThreadStatus(thread);
    if (status === "approval" || status === "input" || status === "request") return "input";
    if (status === "failed" || status === "limited") return null;
    if (
      status === "preparing" ||
      status === "working" ||
      status === "waiting" ||
      (thread.pendingBackgroundTasks?.length ?? 0) > 0
    )
      return "working";
    return thread.latestRun?.status === "completed" &&
      thread.source?.latestRunCompletedAt != null &&
      Number.isFinite(Date.parse(thread.latestRun.completedAt ?? ""))
      ? "done"
      : null;
  }
  const pill = resolveThreadStatusPill({ thread });
  if (layout === "legacy") {
    switch (pill?.label) {
      case "Working":
      case "Waiting":
      case "Connecting":
        return "working";
      case "Pending Approval":
      case "Awaiting Input":
      case "Guest Request":
        return "input";
      case "Completed":
        return "done";
      default:
        return null;
    }
  }
  const status = resolveSidebarThreadStatus(thread);
  // Worktree setup is its own sidebar status; like the row and folder dot, it is still work.
  if (status === "preparing") return "working";
  const topStatus = resolveSidebarV2TopStatus({
    status,
    isUnread: hasUnseenCompletion(thread),
    isWoke,
  });
  if (topStatus === "working" || topStatus === "waiting") return "working";
  if (topStatus === "approval" || topStatus === "input" || topStatus === "request") return "input";
  return topStatus === "done" ? "done" : null;
}

export function selectThreadStatus<T>(
  scopedThreads: ReadonlyArray<T>,
  filter: ThreadStatusFilter,
  classify: (thread: T) => ThreadStatus | null,
  isPinned?: (thread: T) => boolean,
): { counts: ThreadStatusCounts; threads: ReadonlyArray<T> } {
  const counts: ThreadStatusCounts = { working: 0, input: 0, done: 0 };
  const selected: T[] = [];
  for (const thread of scopedThreads) {
    const status = classify(thread);
    if (status !== null) counts[status] += 1;
    const matches =
      filter === "hide-working"
        ? status !== "working"
        : filter === "pinned"
          ? isPinned
            ? isPinned(thread)
            : (thread as { pinnedAt?: string | null; settledOverride?: string | null }).pinnedAt !=
                null &&
              (thread as { settledOverride?: string | null }).settledOverride !== "settled"
          : status === filter;
    if (matches) {
      selected.push(thread);
    }
  }
  return { counts, threads: filter === "all" || filter === "recent" ? scopedThreads : selected };
}

/**
 * How many unsettled threads the person has, at any age: idle, read and snoozed ones count too.
 * A fork is a row of its own, so it counts; delegated work never does, even without its parent.
 */
export function countCurrentThreads(
  threads: ReadonlyArray<
    Pick<SidebarThreadSummary, "lineage" | "delegatedFrom" | "settledOverride">
  >,
): number {
  return threads.filter(
    (thread) =>
      thread.settledOverride !== "settled" &&
      thread.delegatedFrom == null &&
      isListedThreadLineage(thread.lineage),
  ).length;
}

export function nextThreadStatusWakeAt(
  scopedThreads: ReadonlyArray<{ snoozedUntil?: string | null }>,
  now: number,
): number | null {
  let next: number | null = null;
  for (const thread of scopedThreads) {
    const wakeAt = Date.parse(thread.snoozedUntil ?? "");
    if (wakeAt > now && (next === null || wakeAt < next)) next = wakeAt;
  }
  return next;
}
