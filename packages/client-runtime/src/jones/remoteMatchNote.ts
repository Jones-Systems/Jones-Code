import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import { mSource, msg, type M } from "gt-i18n";

/** Why a task sent to a linked computer still waits while no thread there is known to run it. */
export function remoteMatchNote(
  task: OrchestrationV2PendingBackgroundTask | undefined,
  resolve: M = mSource,
): string | null {
  return task?.kind === "subagent" && task.awaitingRemoteMatch === true
    ? resolve(msg("Waiting to be matched with another computer"))
    : null;
}
