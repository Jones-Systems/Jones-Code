import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

/**
 * When the thread's own wait on the user began. Phones key alerts by this time, and the thread's
 * time moves with later events, so using that rang again for the same wait after a restart.
 */
export function waitAlertTime(
  thread: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest" | "pendingBackgroundTasks">,
): string | null {
  const request = thread.pendingRuntimeRequest;
  if (request !== null && request.kind !== "auth_refresh") {
    return DateTime.formatIso(request.createdAt);
  }
  // Undated marks come from older rosters and keep the thread's time.
  return (thread.pendingBackgroundTasks ?? []).reduce<string | null>((newest, task) => {
    const at = task.needsUserAction === true ? (task.needsUserActionAt ?? null) : null;
    return at !== null && (newest === null || at > newest) ? at : newest;
  }, null);
}
