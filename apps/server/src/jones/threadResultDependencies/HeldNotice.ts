import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import type { Dependency } from "./DependencyStore.ts";

/** A shorter hold is usually the receiving owner still reading the request. */
export const ADMISSION_HELD_NOTICE_MS = 5 * 60_000;

/**
 * Told once to a thread whose request is held for approval in the receiving environment. Until
 * then the waiter sleeps with nothing to tell a held request from one being worked on, and the
 * hold has no deadline.
 */
export function heldNotice(
  dependency: Pick<
    Dependency,
    "dependencyId" | "targetLabel" | "targetThreadId" | "targetEnvironmentId"
  >,
  heldMs: number,
): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const minutes = Math.max(1, Math.round(heldMs / 60_000));
  const target = dependency.targetLabel.slice(0, 160);
  return {
    text: [
      `Your request to ${target} (${dependency.targetThreadId}) in linked environment ${dependency.targetEnvironmentId ?? "local"} has waited ${minutes} minutes for its owner to approve it there. It has not been delivered and no work has started on it.`,
      "Do not send it again: the original stays queued for that approval and is delivered once approved. This thread is still waiting and is woken with the result.",
      `If the work cannot wait, tell the user that the request needs approval in that environment, or stop waiting with t3_thread_dependency_release for dependency ${dependency.dependencyId}. Otherwise end your turn.`,
    ].join(" "),
    notification: {
      source: { kind: "background_task" },
      outcome: "updated",
      summary: `Request to ${target} is held for approval`,
    },
  };
}
