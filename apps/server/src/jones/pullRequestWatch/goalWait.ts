import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";

import { baselineIsNews } from "./checkObservation.ts";

export function watchAwaitsChecks(watch: ThreadPullRequestWatch): boolean {
  // An unanswered watch will get a baseline or a fresh read after a push.
  return watch.checksPending !== false;
}

/**
 * A check wait that ended without check news owes its thread a wake whatever the provider. A
 * native goal is one way a thread waits; a thread without one (a provider with no goal controls)
 * ended its turn on the watch's promise to wake it, and is just as stuck if the wait ends quietly.
 * The watch must have known checks were running, or have read too late to see them run.
 */
export function checkWaitEndsWithoutGoal(watch: ThreadPullRequestWatch, now: number): boolean {
  return watchAwaitsChecks(watch) && baselineIsNews(watch, now);
}

export function threadHasWaitingGoal(records: {
  readonly thread: Pick<OrchestrationV2AppThread, "activeProviderThreadId">;
  readonly providerThreads: ReadonlyArray<Pick<OrchestrationV2ProviderThread, "id" | "goal">>;
}): boolean {
  const goal = records.providerThreads.find(
    (provider) => provider.id === records.thread.activeProviderThreadId,
  )?.goal;
  // The first read can finish before the goal releases its turn or after it has yielded.
  return goal?.status === "active" || goal?.status === "paused";
}

export function pullRequestWatchWillWake(
  thread: Pick<
    OrchestrationV2AppThread,
    "archivedAt" | "deletedAt" | "settledAt" | "settledOverride" | "pullRequests"
  >,
): boolean {
  return (
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.settledAt === null &&
    thread.settledOverride !== "settled" &&
    (thread.pullRequests ?? []).some(
      (link) =>
        link.source !== "stack-dismissed" &&
        link.snapshot?.state !== "merged" &&
        link.watch !== undefined &&
        watchAwaitsChecks(link.watch),
    )
  );
}
