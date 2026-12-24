import type { EnvironmentThreadShell } from "../../state/models.ts";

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
  if (thread.lastVisitedAt == null) return false;
  return Date.parse(now) - Date.parse(thread.lastVisitedAt) <= RECENTLY_OPENED_MS;
}
