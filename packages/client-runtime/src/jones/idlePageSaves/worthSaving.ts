import type { EnvironmentThreadShell } from "../../state/models.ts";
import { isThreadRunWorking } from "../../state/threadInbox.ts";
import { effectiveSnoozed } from "../../state/threadSettled.ts";

/** A thread opened within this time is likely to be opened again when it finishes. */
const RECENTLY_OPENED_MS = 24 * 60 * 60 * 1_000;

/**
 * Whether to download a thread's page before anyone opens it: only a pinned thread, one opened in
 * the last day on any device, or one that waits on the user. Any other thread loads when opened.
 */
export function isWorthSavingAhead(
  thread: Pick<
    EnvironmentThreadShell,
    | "pinnedAt"
    | "opens"
    | "lastVisitedAt"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "hasActionableProposedPlan"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "latestRun"
  >,
  now: string,
): boolean {
  if (thread.pinnedAt !== null) return true;
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.hasActionableProposedPlan ||
    thread.pendingSubagentRequest != null ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    thread.latestRun?.status === "failed"
  ) {
    return true;
  }
  // Reopening a thread that has nothing new to read moves `opens`, not the visit.
  const openedAt =
    thread.opens?.openedAt ??
    (thread.lastVisitedAt == null ? undefined : Date.parse(thread.lastVisitedAt));
  return openedAt !== undefined && Date.parse(now) - openedAt <= RECENTLY_OPENED_MS;
}

/** Whether a page skipped earlier should still be saved. A working thread saves when it finishes. */
export function isStillWorthSaving(thread: EnvironmentThreadShell, now: string): boolean {
  return (
    !isThreadRunWorking(thread) &&
    thread.settledOverride !== "settled" &&
    !effectiveSnoozed(thread, { now }) &&
    isWorthSavingAhead(thread, now)
  );
}
