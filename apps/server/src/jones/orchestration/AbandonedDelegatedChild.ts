import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";

/**
 * Settling a delegated child turns off its auto-resume and detaches its session, so the work its
 * result still awaits can no longer arrive. With a terminal result run and nothing executing,
 * its task ends from that run instead of holding the parent "waiting".
 */
export function delegatedChildAbandoned(
  thread: Pick<OrchestrationV2AppThread, "settledOverride">,
  progress: {
    readonly state: "working" | "waiting_for_children" | "result_available";
    readonly resultRun: unknown;
  },
): boolean {
  return (
    thread.settledOverride === "settled" &&
    progress.resultRun !== undefined &&
    progress.state !== "working"
  );
}

/** A settled parent asked for no more turns, so an abandoned child's result does not wake it. */
export function abandonedResultSkipsWake(
  parent: Pick<OrchestrationV2AppThread, "settledOverride">,
): boolean {
  return parent.settledOverride === "settled";
}

/** Settling a delegated child can end the task its parent still holds open. */
export function isDelegatedChildThread(
  thread: Pick<OrchestrationV2AppThread, "lineage" | "forkedFrom">,
): boolean {
  return (
    thread.lineage.relationshipToParent === "subagent" &&
    thread.lineage.parentThreadId !== null &&
    thread.forkedFrom?.type === "node"
  );
}
