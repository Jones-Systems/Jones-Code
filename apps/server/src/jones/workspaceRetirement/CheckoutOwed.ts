import type { CheckoutOwedReason } from "@t3tools/contracts/jones/checkoutOwed";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadListItem } from "@t3tools/contracts/orchestratorMcp";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

export type CheckoutOwedFacts = Pick<
  OrchestrationV2ThreadShell,
  | "deletedAt"
  | "settledAt"
  | "settledOverride"
  | "pinnedAt"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "pullRequests"
  | "activeRunId"
  | "activityRunStatus"
  | "runningSubagentCount"
  | "blockedOnThreadWait"
>;

/**
 * Every reason the thread's checkout is still owed. A deleted thread owes nothing: no answer or
 * wake can reach it. Status alone never clears a reason: a completed, failed or idle thread can
 * still be waiting on its owner's answer, a pull request watch's next wake, or its pin.
 */
function checkoutOwedReasons(thread: CheckoutOwedFacts): ReadonlyArray<CheckoutOwedReason> {
  if (thread.deletedAt !== null) return [];
  const reasons: CheckoutOwedReason[] = [];
  // Provider approvals and asynchronous owner user-response requests both project here, and the
  // asynchronous ones stay pending after their run ends.
  if (thread.pendingRuntimeRequest !== null) reasons.push("pending_input");
  if (
    visibleThreadPullRequests(thread.pullRequests ?? []).some((link) => link.watch !== undefined) ||
    (thread.pendingBackgroundTasks ?? []).some(isPullRequestWatchTask)
  )
    reasons.push("pr_watch");
  if (thread.pinnedAt != null) reasons.push("pinned");
  if (
    thread.activeRunId !== null ||
    thread.activityRunStatus != null ||
    (thread.runningSubagentCount ?? 0) > 0 ||
    (thread.pendingBackgroundTasks ?? []).some((task) => !isPullRequestWatchTask(task))
  )
    reasons.push("live_or_queued_work");
  if (thread.blockedOnThreadWait) reasons.push("pending_dependency");
  if (thread.settledAt === null || thread.settledOverride === "active") reasons.push("unsettled");
  return reasons;
}

const KEEP_REASONS: Readonly<Record<Exclude<CheckoutOwedReason, "unsettled">, string>> = {
  pending_input: "thread is waiting for an answer",
  pr_watch: "thread is watching a pull request",
  pinned: "thread is pinned",
  live_or_queued_work: "thread is running or has pending work",
  pending_dependency: "thread is waiting on another thread",
};

/** Why the checkout must stay, in the owner's words; empty exactly when `threadOwesCheckout` is false. */
export function checkoutKeepReasons(thread: CheckoutOwedFacts): ReadonlyArray<string> {
  return checkoutOwedReasons(thread).flatMap((reason) =>
    reason === "unsettled" ? [] : [KEEP_REASONS[reason]],
  );
}

/**
 * Whether retirement or storage cleanup must keep the checkout. `unsettled` alone is advisory for
 * external tools: owner-approved retirement and inactivity cleanup may still take an unsettled
 * thread's checkout when nothing else is owed.
 */
export function threadOwesCheckout(thread: CheckoutOwedFacts): boolean {
  return checkoutKeepReasons(thread).length > 0;
}

/** Storage cleanup's keep reason for a pin or watch, which are not running work. */
export function checkoutOwedKeepReason(threads: ReadonlyArray<CheckoutOwedFacts>): string | null {
  const reasons = new Set(threads.flatMap(checkoutOwedReasons));
  if (reasons.has("pinned")) return KEEP_REASONS.pinned;
  if (reasons.has("pr_watch")) return KEEP_REASONS.pr_watch;
  return null;
}

/** The read-only listing external cleanup tools build protect lists from; any reason keeps it. */
export function checkoutOwedListing(
  thread: CheckoutOwedFacts,
): Required<Pick<OrchestratorMcpThreadListItem, "checkoutOwed" | "checkoutOwedReasons">> {
  const reasons = checkoutOwedReasons(thread);
  return { checkoutOwed: reasons.length > 0, checkoutOwedReasons: [...reasons] };
}
