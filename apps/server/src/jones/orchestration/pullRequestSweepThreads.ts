import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";

import type { ThreadMetadata } from "./threadMetadataReads.ts";

/** Which settled threads a pull request sweep reads besides every unsettled one. */
export type PullRequestSweepSettled =
  | "none"
  | { readonly recent: number }
  | { readonly threadIds: ReadonlyArray<ThreadId> };

const isSettled = (thread: ThreadMetadata) =>
  thread.settledAt !== null || thread.settledOverride === "settled";

/**
 * Jones reads sweep candidates from thread metadata rather than the projection snapshot. This
 * keeps upstream's selection: every unsettled thread, plus either the newest settled threads that
 * still have a branch and no branch pull request, or the named settled threads awaiting backfill.
 */
export function selectPullRequestSweepThreads<T extends ThreadMetadata>(
  threads: ReadonlyArray<T>,
  settled: PullRequestSweepSettled,
): ReadonlyArray<T> {
  if (settled === "none") return threads.filter((thread) => !isSettled(thread));
  let included: ReadonlySet<ThreadId>;
  if ("recent" in settled) {
    included = new Set(
      threads
        .filter(
          (thread) =>
            isSettled(thread) && thread.branch !== null && thread.branchPullRequest == null,
        )
        .toSorted((a, b) => {
          const byUpdate =
            DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt);
          return byUpdate !== 0 ? byUpdate : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .slice(0, Math.max(0, settled.recent))
        .map((thread) => thread.id),
    );
  } else {
    included = new Set(settled.threadIds);
  }
  return threads.filter((thread) => !isSettled(thread) || included.has(thread.id));
}
